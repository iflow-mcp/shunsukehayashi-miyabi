/**
 * GitHubClient - GitHub REST API Integration
 *
 * Features:
 * - Issue fetching with Octokit
 * - 5-minute TTL caching
 * - Rate limit handling
 * - Owner/repo auto-detection
 */
import { Octokit } from '@octokit/rest';
import { execSync } from 'child_process';
import type { Issue } from '../types/index';

export interface GitHubClientOptions {
  /**
   * GitHub Personal Access Token
   */
  token: string;

  /**
   * Cache TTL in milliseconds (default: 5 minutes)
   */
  cacheTTL?: number;

  /**
   * Enable debug logging
   */
  debug?: boolean;
}

export class GitHubClient {
  private octokit: Octokit;
  private cache: Map<number, { issue: Issue; expiresAt: number }> = new Map();
  private cacheTTL: number;
  private debug: boolean;

  constructor(options: GitHubClientOptions) {
    this.octokit = new Octokit({ auth: options.token });
    this.cacheTTL = options.cacheTTL ?? 5 * 60 * 1000; // Default: 5 minutes
    this.debug = options.debug ?? false;
  }

  /**
   * Fetch an issue from GitHub
   * @param owner Repository owner
   * @param repo Repository name
   * @param issueNumber Issue number
   * @returns Issue object or null if not found
   */
  async fetchIssue(
    owner: string,
    repo: string,
    issueNumber: number
  ): Promise<Issue | null> {
    // Check cache first
    const cached = this.cache.get(issueNumber);
    if (cached && cached.expiresAt > Date.now()) {
      if (this.debug) {
        console.log(`[GitHubClient] Cache hit for issue #${issueNumber}`);
      }
      return cached.issue;
    }

    if (this.debug) {
      console.log(`[GitHubClient] Fetching issue #${issueNumber} from GitHub API`);
    }

    try {
      const { data } = await this.octokit.rest.issues.get({
        owner,
        repo,
        issue_number: issueNumber,
      });

      const issue: Issue = {
        number: data.number,
        title: data.title,
        body: data.body || '',
        state: data.state as 'open' | 'closed',
        labels: data.labels.map((l) =>
          typeof l === 'string' ? l : l.name || ''
        ),
        assignee: data.assignee?.login,
        createdAt: data.created_at,
        updatedAt: data.updated_at,
        url: data.html_url,
      };

      // Cache with expiration time
      this.cache.set(issueNumber, {
        issue,
        expiresAt: Date.now() + this.cacheTTL,
      });

      if (this.debug) {
        console.log(`[GitHubClient] Cached issue #${issueNumber} for ${this.cacheTTL}ms`);
      }

      return issue;
    } catch (error: any) {
      if (error.status === 404) {
        console.error(`[GitHubClient] Issue #${issueNumber} not found in ${owner}/${repo}`);
        return null;
      }

      if (error.status === 403 && error.response?.headers['x-ratelimit-remaining'] === '0') {
        const resetTime = new Date(
          parseInt(error.response.headers['x-ratelimit-reset']) * 1000
        );
        throw new Error(
          `GitHub API rate limit exceeded. Resets at ${resetTime.toISOString()}`
        );
      }

      // Re-throw other errors
      throw error;
    }
  }

  /**
   * Extract owner and repo from git remote URL
   * @returns Object with owner and repo
   * @throws Error if remote URL is not a valid GitHub URL
   */
  extractOwnerRepo(): { owner: string; repo: string } {
    try {
      const remoteUrl = execSync('git config --get remote.origin.url', {
        encoding: 'utf-8',
      }).trim();

      // Match both HTTPS and SSH formats
      // HTTPS: https://github.com/owner/repo.git
      // SSH: git@github.com:owner/repo.git
      const match = remoteUrl.match(/github\.com[:/]([^/]+)\/(.+?)(\.git)?$/);
      if (!match) {
        throw new Error(`Invalid GitHub remote URL: ${remoteUrl}`);
      }

      return { owner: match[1], repo: match[2] };
    } catch (error: any) {
      if (error.message.includes('Invalid GitHub remote URL')) {
        throw error;
      }
      throw new Error(
        `Failed to extract owner/repo from git remote: ${error.message}`
      );
    }
  }

  /**
   * Fetch multiple issues in parallel
   * @param owner Repository owner
   * @param repo Repository name
   * @param issueNumbers Array of issue numbers
   * @returns Array of Issue objects (nulls for not found issues)
   */
  async fetchIssues(
    owner: string,
    repo: string,
    issueNumbers: number[]
  ): Promise<Array<Issue | null>> {
    return Promise.all(
      issueNumbers.map((issueNumber) => this.fetchIssue(owner, repo, issueNumber))
    );
  }

  /**
   * Create a comment on a GitHub Issue
   */
  async createIssueComment(
    owner: string,
    repo: string,
    issueNumber: number,
    body: string
  ): Promise<{ id: number; url: string }> {
    if (this.debug) {
      console.log(`[GitHubClient] Creating comment on issue #${issueNumber}`);
    }

    const { data } = await this.octokit.rest.issues.createComment({
      owner,
      repo,
      issue_number: issueNumber,
      body,
    });

    return { id: data.id, url: data.html_url };
  }

  /**
   * List open issues with optional label filter
   */
  async listIssues(
    owner: string,
    repo: string,
    options: { labels?: string; state?: 'open' | 'closed' | 'all'; perPage?: number } = {}
  ): Promise<Issue[]> {
    if (this.debug) {
      console.log(`[GitHubClient] Listing issues for ${owner}/${repo}`);
    }

    const { data } = await this.octokit.rest.issues.listForRepo({
      owner,
      repo,
      state: options.state || 'open',
      labels: options.labels,
      per_page: options.perPage || 30,
    });

    return data
      .filter(item => !item.pull_request) // Exclude PRs
      .map(item => ({
        number: item.number,
        title: item.title,
        body: item.body || '',
        state: item.state as 'open' | 'closed',
        labels: item.labels.map((l: any) => typeof l === 'string' ? l : l.name || ''),
        assignee: item.assignee?.login,
        createdAt: item.created_at,
        updatedAt: item.updated_at,
        url: item.html_url,
      }));
  }

  /**
   * Clear the cache
   */
  clearCache(): void {
    this.cache.clear();
    if (this.debug) {
      console.log('[GitHubClient] Cache cleared');
    }
  }

  /**
   * Get cache statistics
   */
  getCacheStats(): {
    size: number;
    validEntries: number;
    expiredEntries: number;
  } {
    const now = Date.now();
    let validEntries = 0;
    let expiredEntries = 0;

    for (const [, value] of this.cache) {
      if (value.expiresAt > now) {
        validEntries++;
      } else {
        expiredEntries++;
      }
    }

    return {
      size: this.cache.size,
      validEntries,
      expiredEntries,
    };
  }

  /**
   * Clean up expired cache entries
   */
  cleanExpiredCache(): void {
    const now = Date.now();
    let cleaned = 0;

    for (const [key, value] of this.cache) {
      if (value.expiresAt <= now) {
        this.cache.delete(key);
        cleaned++;
      }
    }

    if (this.debug && cleaned > 0) {
      console.log(`[GitHubClient] Cleaned ${cleaned} expired cache entries`);
    }
  }

  /**
   * Check GitHub API rate limit status
   */
  async getRateLimitStatus(): Promise<{
    limit: number;
    remaining: number;
    reset: Date;
    used: number;
  }> {
    const { data } = await this.octokit.rest.rateLimit.get();
    const core = data.resources.core;

    return {
      limit: core.limit,
      remaining: core.remaining,
      reset: new Date(core.reset * 1000),
      used: core.used,
    };
  }
}
