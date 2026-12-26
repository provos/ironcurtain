import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import * as http from 'node:http';
import type { Socket } from 'node:net';
import * as tls from 'node:tls';
import * as crypto from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadOrCreateCA, type CertificateAuthority } from '../src/docker/ca.js';
import { createMitmProxy, type MitmProxy, type MitmProxyOptions } from '../src/docker/mitm-proxy.js';
import type { OAuthTokenManager } from '../src/docker/oauth-token-manager.js';
import {
  anthropicRequestRewriter,
  isEndpointAllowed,
  stripScheduleSkillTools,
  stripScheduleSkillToolReferences,
  stripServerSideTools,
  shouldRewriteBody,
  type AgentKind,
  type ProviderConfig,
} from '../src/docker/provider-config.js';
import type { RegistryConfig } from '../src/docker/package-types.js';
import { DENY_ALL_VALIDATOR, createPackageValidator } from '../src/docker/package-validator.js';
import { generateFakeKey } from '../src/docker/fake-keys.js';
import type { DestinationBoundRequest, OutboundTransport } from '../src/docker/outbound-transport.js';
import { createRegistryEgressGuard } from '../src/docker/registry-egress-proxy.js';
import * as logger from '../src/logger.js';

// Mock node:https so a single test can observe the upstream target of a
// registry forward. The default wraps the real implementation (call-through),
// so every other TLS test in this file behaves exactly as before; only the
// Debian-upstream-port test installs a one-shot override via mockImplementationOnce.
vi.mock('node:https', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:https')>();
  return { ...actual, request: vi.fn(actual.request) };
});

// --- Test helpers ---

/**
 * Waits for a condition to become true by polling on the microtask queue.
 * Much faster than a fixed setTimeout when waiting for async events to propagate.
 */
function waitFor(
  condition: () => boolean,
  { timeoutMs = 500, intervalMs = 1 }: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (condition()) {
      resolve();
      return;
    }
    const deadline = Date.now() + timeoutMs;
    const check = (): void => {
      if (condition()) {
        resolve();
      } else if (Date.now() > deadline) {
        reject(new Error(`waitFor timed out after ${timeoutMs}ms`));
      } else {
        setTimeout(check, intervalMs);
      }
    };
    setTimeout(check, intervalMs);
  });
}

/** DNS lookup that resolves all hostnames to 127.0.0.1 for testing. */
const localhostDnsLookup: MitmProxyOptions['dnsLookup'] = (_hostname, opts, cb) => {
  if ((opts as { all?: boolean }).all) {
    cb(null, [{ address: '127.0.0.1', family: 4 }] as never);
  } else {
    cb(null, '127.0.0.1', 4);
  }
};

/** Sends a CONNECT request to the proxy via UDS, returns client socket + status. */
function sendConnect(
  socketPath: string,
  host: string,
  port: number,
): Promise<{ socket: import('node:net').Socket | null; statusCode: number }> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      socketPath,
      method: 'CONNECT',
      path: `${host}:${port}`,
    });

    req.on('connect', (res, socket) => {
      resolve({ socket, statusCode: res.statusCode ?? 0 });
    });

    req.on('error', reject);

    req.on('response', (res) => {
      resolve({ socket: null, statusCode: res.statusCode ?? 0 });
    });

    req.end();
  });
}

function sendPlainHttpRequest(socketPath: string, path: string): Promise<{ statusCode: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.get({ socketPath, path }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => (body += chunk));
      res.on('end', () => resolve({ statusCode: res.statusCode ?? 0, body }));
      res.on('error', reject);
    });
    req.on('error', reject);
  });
}

/**
 * Performs a TLS handshake on an already-CONNECT'd socket,
 * then sends an HTTP request over it.
 */
function makeHttpsRequest(
  socket: import('node:net').Socket,
  ca: CertificateAuthority,
  host: string,
  options: {
    method?: string;
    path?: string;
    headers?: Record<string, string>;
    body?: string;
  },
): Promise<{ statusCode: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const tlsSocket = tls.connect(
      {
        socket,
        servername: host,
        ca: ca.certPem,
      },
      () => {
        const method = options.method ?? 'GET';
        const path = options.path ?? '/';
        const headers: Record<string, string> = {
          host,
          connection: 'close',
          ...options.headers,
        };

        if (options.body) {
          headers['content-length'] = Buffer.byteLength(options.body).toString();
        }

        const headerLines = Object.entries(headers)
          .map(([k, v]) => `${k}: ${v}`)
          .join('\r\n');
        const reqStr = `${method} ${path} HTTP/1.1\r\n${headerLines}\r\n\r\n`;
        tlsSocket.write(reqStr);
        if (options.body) tlsSocket.write(options.body);

        // Parse response manually
        let data = '';
        tlsSocket.on('data', (chunk) => {
          data += chunk.toString();
        });
        tlsSocket.on('end', () => {
          const [headerSection, ...bodyParts] = data.split('\r\n\r\n');
          const statusLine = headerSection.split('\r\n')[0];
          const statusCode = parseInt(statusLine.split(' ')[1], 10);
          const responseHeaders: Record<string, string> = {};
          for (const line of headerSection.split('\r\n').slice(1)) {
            const colonIdx = line.indexOf(':');
            if (colonIdx > 0) {
              responseHeaders[line.substring(0, colonIdx).toLowerCase().trim()] = line.substring(colonIdx + 1).trim();
            }
          }
          resolve({
            statusCode,
            headers: responseHeaders,
            body: bodyParts.join('\r\n\r\n'),
          });
        });
        tlsSocket.on('error', reject);
      },
    );
    tlsSocket.on('error', reject);
  });
}

// --- Tests ---

describe('isEndpointAllowed', () => {
  const config: ProviderConfig = {
    host: 'api.example.com',
    displayName: 'Example',
    allowedEndpoints: [
      { method: 'POST', path: '/v1/messages' },
      { method: 'GET', path: '/v1/models' },
      { method: 'POST', path: '/v1beta/models/*/generateContent' },
    ],
    keyInjection: { type: 'header', headerName: 'x-api-key' },
    fakeKeyPrefix: 'test-',
  };

  it('allows exact match', () => {
    expect(isEndpointAllowed(config, 'POST', '/v1/messages')).toBe(true);
  });

  it('allows exact match with query string stripped', () => {
    expect(isEndpointAllowed(config, 'POST', '/v1/messages?foo=bar')).toBe(true);
  });

  it('blocks wrong method', () => {
    expect(isEndpointAllowed(config, 'GET', '/v1/messages')).toBe(false);
  });

  it('blocks unlisted path', () => {
    expect(isEndpointAllowed(config, 'POST', '/v1/other')).toBe(false);
  });

  it('allows glob pattern match', () => {
    expect(isEndpointAllowed(config, 'POST', '/v1beta/models/gemini-pro/generateContent')).toBe(true);
  });

  it('blocks glob with extra segments', () => {
    expect(isEndpointAllowed(config, 'POST', '/v1beta/models/a/b/generateContent')).toBe(false);
  });

  it('returns false for undefined method or path', () => {
    expect(isEndpointAllowed(config, undefined, '/v1/messages')).toBe(false);
    expect(isEndpointAllowed(config, 'POST', undefined)).toBe(false);
  });
});

describe('stripServerSideTools', () => {
  it('returns null when body has no tools field', () => {
    expect(stripServerSideTools({ model: 'claude-3', messages: [] })).toBeNull();
  });

  it('returns null when tools array is empty', () => {
    expect(stripServerSideTools({ tools: [] })).toBeNull();
  });

  it('returns null when all tools are custom (no type field)', () => {
    const body = {
      tools: [
        { name: 'read_file', input_schema: {} },
        { name: 'write_file', input_schema: {} },
      ],
    };
    expect(stripServerSideTools(body)).toBeNull();
  });

  it('returns null when all tools have type "custom"', () => {
    const body = {
      tools: [{ name: 'read_file', type: 'custom', input_schema: {} }],
    };
    expect(stripServerSideTools(body)).toBeNull();
  });

  it('strips server-side tools and keeps custom tools', () => {
    const body = {
      model: 'claude-3',
      tools: [
        { name: 'read_file', input_schema: {} },
        { type: 'web_search_20250305' },
        { name: 'write_file', type: 'custom', input_schema: {} },
        { type: 'computer_20250124', display_width: 1024 },
      ],
    };
    const result = stripServerSideTools(body);
    expect(result).not.toBeNull();
    expect(result!.modified.tools).toEqual([
      { name: 'read_file', input_schema: {} },
      { name: 'write_file', type: 'custom', input_schema: {} },
    ]);
    expect(result!.stripped).toEqual(['web_search_20250305', 'computer_20250124']);
    expect(result!.modified.model).toBe('claude-3');
  });

  it('returns empty tools array when all tools are server-side', () => {
    const body = {
      tools: [{ type: 'web_search_20250305' }, { type: 'computer_20250124' }],
    };
    const result = stripServerSideTools(body);
    expect(result).not.toBeNull();
    expect(result!.modified.tools).toEqual([]);
    expect(result!.stripped).toEqual(['web_search_20250305', 'computer_20250124']);
  });
});

describe('stripScheduleSkillTools', () => {
  it('returns null when body has no tools field', () => {
    expect(stripScheduleSkillTools({ model: 'claude-3', messages: [] })).toBeNull();
  });

  it('returns null when tools array is empty', () => {
    expect(stripScheduleSkillTools({ tools: [] })).toBeNull();
  });

  it('returns null when no tool name matches the schedule skill set', () => {
    const body = {
      tools: [
        { name: 'read_file', input_schema: {} },
        { name: 'Bash', input_schema: {} },
        { name: 'Skill', input_schema: {} },
      ],
    };
    expect(stripScheduleSkillTools(body)).toBeNull();
  });

  it('strips ScheduleWakeup and the Cron tool family by name', () => {
    const body = {
      model: 'claude-3',
      tools: [
        { name: 'Read', input_schema: {} },
        { name: 'ScheduleWakeup', input_schema: {} },
        { name: 'CronCreate', input_schema: {} },
        { name: 'CronList', input_schema: {} },
        { name: 'CronDelete', input_schema: {} },
        { name: 'Bash', input_schema: {} },
      ],
    };
    const result = stripScheduleSkillTools(body);
    expect(result).not.toBeNull();
    expect(result!.modified.tools).toEqual([
      { name: 'Read', input_schema: {} },
      { name: 'Bash', input_schema: {} },
    ]);
    expect(result!.stripped).toEqual(['ScheduleWakeup', 'CronCreate', 'CronList', 'CronDelete']);
    expect(result!.modified.model).toBe('claude-3');
  });

  it('strips only schedule tools and leaves server-side tools alone', () => {
    // stripScheduleSkillTools is name-keyed; server-side tools (no `name`,
    // identified by `type`) are out of its remit and must pass through.
    const body = {
      tools: [{ name: 'ScheduleWakeup', input_schema: {} }, { type: 'web_search_20250305' }],
    };
    const result = stripScheduleSkillTools(body);
    expect(result).not.toBeNull();
    expect(result!.modified.tools).toEqual([{ type: 'web_search_20250305' }]);
    expect(result!.stripped).toEqual(['ScheduleWakeup']);
  });

  it('does not strip tools whose name happens to be similar but not exact', () => {
    const body = {
      tools: [
        { name: 'schedulewakeup', input_schema: {} }, // case-sensitive
        { name: 'ScheduleWakeupExtra', input_schema: {} },
        { name: 'Cron', input_schema: {} },
      ],
    };
    expect(stripScheduleSkillTools(body)).toBeNull();
  });
});

describe('stripScheduleSkillToolReferences', () => {
  /** Reach into a single-message, single-block fixture's tool_result.content. */
  function innerOf(result: { modified: Record<string, unknown> }): Array<Record<string, unknown>> {
    const msg = (result.modified.messages as Array<Record<string, unknown>>)[0];
    const block = (msg.content as Array<Record<string, unknown>>)[0];
    return block.content as Array<Record<string, unknown>>;
  }

  it('returns null when body has no messages field', () => {
    expect(stripScheduleSkillToolReferences({ model: 'claude-3' })).toBeNull();
  });

  it('returns null when messages array is empty', () => {
    expect(stripScheduleSkillToolReferences({ messages: [] })).toBeNull();
  });

  it('returns null when no tool_result references stripped tools', () => {
    const body = {
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'toolu_abc',
              content: [
                { type: 'tool_reference', tool_name: 'TodoWrite' },
                { type: 'tool_reference', tool_name: 'TaskOutput' },
              ],
            },
          ],
        },
      ],
    };
    expect(stripScheduleSkillToolReferences(body)).toBeNull();
  });

  it('drops tool_reference entries for schedule-skill tool names', () => {
    const body = {
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'toolu_abc',
              content: [
                { type: 'tool_reference', tool_name: 'TaskOutput' },
                { type: 'tool_reference', tool_name: 'CronCreate' },
                { type: 'tool_reference', tool_name: 'ScheduleWakeup' },
                { type: 'tool_reference', tool_name: 'TodoWrite' },
              ],
            },
          ],
        },
      ],
    };
    const result = stripScheduleSkillToolReferences(body);
    expect(result).not.toBeNull();
    expect(result!.stripped).toEqual(['tool_reference:CronCreate', 'tool_reference:ScheduleWakeup']);
    expect(innerOf(result!)).toEqual([
      { type: 'tool_reference', tool_name: 'TaskOutput' },
      { type: 'tool_reference', tool_name: 'TodoWrite' },
    ]);
  });

  it('substitutes a placeholder when every entry was stripped', () => {
    const body = {
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'toolu_abc',
              content: [
                { type: 'tool_reference', tool_name: 'CronCreate' },
                { type: 'tool_reference', tool_name: 'CronDelete' },
              ],
            },
          ],
        },
      ],
    };
    const result = stripScheduleSkillToolReferences(body);
    expect(result).not.toBeNull();
    expect(innerOf(result!)).toEqual([{ type: 'text', text: '(filtered)' }]);
  });

  it('removes <function> schema blocks naming stripped tools from text content', () => {
    const body = {
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'toolu_abc',
              content: [
                {
                  type: 'text',
                  text:
                    '<functions>\n' +
                    '<function>{"description":"Sched","name":"CronCreate","parameters":{}}</function>\n' +
                    '<function>{"description":"Todos","name":"TodoWrite","parameters":{}}</function>\n' +
                    '</functions>',
                },
              ],
            },
          ],
        },
      ],
    };
    const result = stripScheduleSkillToolReferences(body);
    expect(result).not.toBeNull();
    expect(result!.stripped).toEqual(['function_block:CronCreate']);
    const innerContent = innerOf(result!);
    expect(innerContent).toHaveLength(1);
    expect((innerContent[0] as { text: string }).text).not.toContain('CronCreate');
    expect((innerContent[0] as { text: string }).text).toContain('TodoWrite');
  });

  it('leaves non-tool_result content blocks untouched', () => {
    const body = {
      messages: [
        {
          role: 'assistant',
          content: [{ type: 'text', text: 'CronCreate is a tool I read about.' }],
        },
      ],
    };
    expect(stripScheduleSkillToolReferences(body)).toBeNull();
  });

  it('leaves messages with string content untouched', () => {
    const body = { messages: [{ role: 'user', content: 'plain string content' }] };
    expect(stripScheduleSkillToolReferences(body)).toBeNull();
  });

  // ToolSearch keyword-match result that wedged a workflow: the CronCreate
  // tool_reference survives in history even though the tools array no
  // longer contains it, so Anthropic 400s the next request.
  it('strips CronCreate from a real-world ToolSearch tool_result fixture', () => {
    const body = {
      model: 'claude-opus-4-7',
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'toolu_01SxC1QRJq1rNG6vRLtQ1gVM',
              content: [
                { type: 'tool_reference', tool_name: 'TaskOutput' },
                { type: 'tool_reference', tool_name: 'TaskStop' },
                { type: 'tool_reference', tool_name: 'Monitor' },
                { type: 'tool_reference', tool_name: 'TodoWrite' },
                { type: 'tool_reference', tool_name: 'CronCreate' },
              ],
            },
          ],
        },
      ],
    };
    const result = stripScheduleSkillToolReferences(body);
    expect(result).not.toBeNull();
    expect(result!.stripped).toEqual(['tool_reference:CronCreate']);
    const serialized = JSON.stringify(result!.modified);
    expect(serialized).not.toContain('CronCreate');
    expect(serialized).toContain('TaskOutput');
    expect(serialized).toContain('TaskStop');
    expect(serialized).toContain('Monitor');
    expect(serialized).toContain('TodoWrite');
  });
});

describe('anthropicRequestRewriter', () => {
  const ctx = (agentKind?: AgentKind) => ({
    method: 'POST',
    path: '/v1/messages',
    agentKind,
  });

  it('strips server-side tools regardless of agentKind', () => {
    const body = {
      tools: [{ name: 'Read', input_schema: {} }, { type: 'web_search_20250305' }],
    };
    for (const kind of ['batch', 'workflow', 'pty', undefined] as const) {
      const result = anthropicRequestRewriter(body, ctx(kind));
      expect(result, `agentKind=${String(kind)}`).not.toBeNull();
      expect(result!.modified.tools).toEqual([{ name: 'Read', input_schema: {} }]);
      expect(result!.stripped).toEqual(['web_search_20250305']);
    }
  });

  it.each(['pty', undefined] as const)('does NOT strip schedule skill tools when agentKind is %s', (agentKind) => {
    const body = {
      tools: [
        { name: 'Read', input_schema: {} },
        { name: 'ScheduleWakeup', input_schema: {} },
      ],
    };
    expect(anthropicRequestRewriter(body, ctx(agentKind))).toBeNull();
  });

  it('strips schedule skill tools when agentKind is batch', () => {
    const body = {
      tools: [
        { name: 'Read', input_schema: {} },
        { name: 'ScheduleWakeup', input_schema: {} },
        { name: 'CronCreate', input_schema: {} },
      ],
    };
    const result = anthropicRequestRewriter(body, ctx('batch'));
    expect(result).not.toBeNull();
    expect(result!.modified.tools).toEqual([{ name: 'Read', input_schema: {} }]);
    expect(result!.stripped).toEqual(['ScheduleWakeup', 'CronCreate']);
  });

  it('strips schedule skill tools when agentKind is workflow', () => {
    const body = {
      tools: [
        { name: 'Read', input_schema: {} },
        { name: 'ScheduleWakeup', input_schema: {} },
        { name: 'CronCreate', input_schema: {} },
      ],
    };
    const result = anthropicRequestRewriter(body, ctx('workflow'));
    expect(result).not.toBeNull();
    expect(result!.modified.tools).toEqual([{ name: 'Read', input_schema: {} }]);
    expect(result!.stripped).toEqual(['ScheduleWakeup', 'CronCreate']);
  });

  it('combines server-side and schedule strips in workflow mode', () => {
    const body = {
      tools: [
        { name: 'Read', input_schema: {} },
        { type: 'web_search_20250305' },
        { name: 'ScheduleWakeup', input_schema: {} },
      ],
    };
    const result = anthropicRequestRewriter(body, ctx('workflow'));
    expect(result).not.toBeNull();
    expect(result!.modified.tools).toEqual([{ name: 'Read', input_schema: {} }]);
    expect(result!.stripped).toEqual(['web_search_20250305', 'ScheduleWakeup']);
  });

  it('returns null when nothing needs stripping in workflow mode', () => {
    const body = { tools: [{ name: 'Read', input_schema: {} }] };
    expect(anthropicRequestRewriter(body, ctx('workflow'))).toBeNull();
  });

  // Real-world regression: the actual broken request shape from the aborted
  // run. The tools array no longer contains CronCreate (Claude Code never
  // surfaced it as a custom tool), but the messages history carries a
  // tool_reference to it from a prior ToolSearch result. Without history
  // scrubbing, the rewriter would forward this unchanged and Anthropic
  // would 400 with "Tool reference 'CronCreate' not found in available
  // tools". Both the tools-array path and the history path must fire.
  it('scrubs both tools array and history references in workflow mode', () => {
    const body = {
      model: 'claude-opus-4-7',
      tools: [
        { name: 'Read', input_schema: {} },
        { name: 'ScheduleWakeup', input_schema: {} },
      ],
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'toolu_01SxC1QRJq1rNG6vRLtQ1gVM',
              content: [
                { type: 'tool_reference', tool_name: 'TaskOutput' },
                { type: 'tool_reference', tool_name: 'CronCreate' },
              ],
            },
          ],
        },
      ],
    };
    const result = anthropicRequestRewriter(body, ctx('workflow'));
    expect(result).not.toBeNull();
    expect(result!.stripped).toEqual(['ScheduleWakeup', 'tool_reference:CronCreate']);
    const serialized = JSON.stringify(result!.modified);
    expect(serialized).not.toContain('CronCreate');
    expect(serialized).not.toContain('ScheduleWakeup');
    expect(serialized).toContain('Read');
    expect(serialized).toContain('TaskOutput');
  });

  it.each(['pty', undefined] as const)('history scrub does NOT fire when agentKind is %s', (agentKind) => {
    const body = {
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'toolu_abc',
              content: [{ type: 'tool_reference', tool_name: 'CronCreate' }],
            },
          ],
        },
      ],
    };
    expect(anthropicRequestRewriter(body, ctx(agentKind))).toBeNull();
  });
});

describe('shouldRewriteBody', () => {
  const configWithRewriter: ProviderConfig = {
    host: 'api.anthropic.com',
    displayName: 'Anthropic',
    allowedEndpoints: [{ method: 'POST', path: '/v1/messages' }],
    keyInjection: { type: 'header', headerName: 'x-api-key' },
    fakeKeyPrefix: 'sk-ant-',
    requestRewriter: stripServerSideTools,
    rewriteEndpoints: ['/v1/messages'],
  };

  const configWithoutRewriter: ProviderConfig = {
    host: 'api.openai.com',
    displayName: 'OpenAI',
    allowedEndpoints: [{ method: 'POST', path: '/v1/chat/completions' }],
    keyInjection: { type: 'bearer' },
    fakeKeyPrefix: 'sk-',
  };

  it('returns false when provider has no rewriter', () => {
    expect(shouldRewriteBody(configWithoutRewriter, 'POST', '/v1/chat/completions')).toBe(false);
  });

  it('returns false for GET requests', () => {
    expect(shouldRewriteBody(configWithRewriter, 'GET', '/v1/messages')).toBe(false);
  });

  it('returns false for non-rewrite paths', () => {
    expect(shouldRewriteBody(configWithRewriter, 'POST', '/v1/messages/count_tokens')).toBe(false);
  });

  it('returns true for POST /v1/messages with Anthropic config', () => {
    expect(shouldRewriteBody(configWithRewriter, 'POST', '/v1/messages')).toBe(true);
  });

  it('returns true with query string in path', () => {
    expect(shouldRewriteBody(configWithRewriter, 'POST', '/v1/messages?beta=true')).toBe(true);
  });

  it('returns false for undefined method or path', () => {
    expect(shouldRewriteBody(configWithRewriter, undefined, '/v1/messages')).toBe(false);
    expect(shouldRewriteBody(configWithRewriter, 'POST', undefined)).toBe(false);
  });
});

describe('generateFakeKey', () => {
  it('generates a key with the given prefix', () => {
    const key = generateFakeKey('sk-ant-api03-');
    expect(key.startsWith('sk-ant-api03-')).toBe(true);
    expect(key.length).toBeGreaterThan('sk-ant-api03-'.length);
  });

  it('generates unique keys each call', () => {
    const key1 = generateFakeKey('test-');
    const key2 = generateFakeKey('test-');
    expect(key1).not.toBe(key2);
  });
});

describe('MitmProxy', () => {
  let proxy: MitmProxy | undefined;
  let tempDir: string;
  let ca: CertificateAuthority;
  let socketPath: string;

  const testProvider: ProviderConfig = {
    host: 'api.test.com',
    displayName: 'Test',
    allowedEndpoints: [
      { method: 'POST', path: '/v1/messages' },
      { method: 'GET', path: '/v1/models' },
    ],
    keyInjection: { type: 'header', headerName: 'x-api-key' },
    fakeKeyPrefix: 'sk-test-',
  };

  const rewriteProvider: ProviderConfig = {
    host: 'api.rewrite-test.com',
    displayName: 'Rewrite Test',
    allowedEndpoints: [{ method: 'POST', path: '/v1/messages' }],
    keyInjection: { type: 'header', headerName: 'x-api-key' },
    fakeKeyPrefix: 'sk-rw-',
    requestRewriter: stripServerSideTools,
    rewriteEndpoints: ['/v1/messages'],
  };

  const rewriteFakeKey = 'sk-rw-fake-key-for-testing';
  const rewriteRealKey = 'sk-rw-real-key-secret';

  const fakeKey = 'sk-test-fake-key-for-testing';
  const realKey = 'sk-real-api-key-secret';

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'mitm-proxy-test-'));
    ca = loadOrCreateCA(join(tempDir, 'ca'));
    socketPath = join(tempDir, 'mitm-proxy.sock');
  });

  afterEach(async () => {
    if (proxy) {
      await proxy.stop();
      proxy = undefined;
    }
    if (tempDir && existsSync(tempDir)) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('starts and listens on the specified socket path', async () => {
    proxy = createMitmProxy({
      socketPath,
      ca,
      providers: [{ config: testProvider, fakeKey, realKey }],
    });
    const addr = await proxy.start();

    expect(addr.socketPath).toBe(socketPath);
    expect(existsSync(socketPath)).toBe(true);
  });

  it('answers the reserved sidecar health request without upstream access', async () => {
    proxy = createMitmProxy({
      socketPath,
      ca,
      providers: [{ config: testProvider, fakeKey, realKey }],
    });
    await proxy.start();

    const response = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = http.request(
        {
          socketPath,
          method: 'GET',
          path: 'http://ironcurtain.invalid/__ironcurtain/health',
        },
        (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (chunk: string) => {
            body += chunk;
          });
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
        },
      );
      req.on('error', reject);
      req.end();
    });

    expect(response).toEqual({ status: 200, body: 'IRONCURTAIN_OK/1\n' });
  });

  it('returns 403 for CONNECT to denied host', async () => {
    proxy = createMitmProxy({
      socketPath,
      ca,
      providers: [{ config: testProvider, fakeKey, realKey }],
    });
    await proxy.start();

    const { socket, statusCode } = await sendConnect(socketPath, 'evil.com', 443);
    expect(statusCode).toBe(403);
    socket?.destroy();
  });

  it('returns 200 for CONNECT to allowed host', async () => {
    proxy = createMitmProxy({
      socketPath,
      ca,
      providers: [{ config: testProvider, fakeKey, realKey }],
    });
    await proxy.start();

    const { socket, statusCode } = await sendConnect(socketPath, 'api.test.com', 443);
    expect(statusCode).toBe(200);
    expect(socket).not.toBeNull();
    socket?.destroy();
  });

  it('returns 405 for non-proxy, non-CONNECT methods', async () => {
    proxy = createMitmProxy({
      socketPath,
      ca,
      providers: [{ config: testProvider, fakeKey, realKey }],
    });
    await proxy.start();

    // A relative URL (not an absolute proxy URL) should still get 405
    const statusCode = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          socketPath,
          method: 'GET',
          path: '/',
        },
        (res) => {
          resolve(res.statusCode ?? 0);
          res.resume();
        },
      );
      req.on('error', reject);
      req.end();
    });

    expect(statusCode).toBe(405);
  });

  it('returns 403 for plain HTTP proxy requests to non-passthrough domains', async () => {
    const logFile = join(tempDir, 'proxy.log');
    logger.setup({ logFilePath: logFile });
    try {
      proxy = createMitmProxy({
        socketPath,
        ca,
        providers: [{ config: testProvider, fakeKey, realKey }],
      });
      await proxy.start();

      const { statusCode, body } = await sendPlainHttpRequest(
        socketPath,
        'http://unknown-domain.example.com/some/path?token=s3cret',
      );

      expect(statusCode).toBe(403);
      expect(body).toMatch(/^Forbidden/);
      expect(body).toContain('unknown-domain.example.com is not on the IronCurtain proxy allowlist');
      expect(body).toContain(
        'If this session supports human approval, use execute_code to call proxy.add_proxy_domain',
      );
      expect(body).toContain('with the domain and a justification');

      const log = readFileSync(logFile, 'utf-8');
      expect(log).toContain('[mitm-proxy] DENIED GET unknown-domain.example.com:80 (plain HTTP)');
      // Path and query stay out of the log; they can carry credentials.
      expect(log).not.toContain('s3cret');
      expect(log).not.toContain('/some/path');
    } finally {
      logger.teardown();
    }
  });

  it.each(['127.0.0.1', 'localhost'])('explains why %s cannot use domain approval', async (host) => {
    proxy = createMitmProxy({ socketPath, ca, providers: [] });
    await proxy.start();

    const { statusCode, body } = await sendPlainHttpRequest(socketPath, `http://${host}:8080/`);
    expect(statusCode).toBe(403);
    expect(body).toContain(
      `${host} is not on the IronCurtain proxy allowlist. This host is ineligible for domain approval.`,
    );
    expect(body).not.toContain('add_proxy_domain');
  });

  it('forwards plain HTTP proxy requests to passthrough domains', async () => {
    // Start a local HTTP server as the upstream target on 127.0.0.1
    const upstream = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, path: req.url, method: req.method }));
    });
    const upstreamPort = await new Promise<number>((resolve) => {
      upstream.listen(0, '127.0.0.1', () => {
        const addr = upstream.address() as import('node:net').AddressInfo;
        resolve(addr.port);
      });
    });

    try {
      proxy = createMitmProxy({
        socketPath,
        ca,
        providers: [],
        // Pass a custom lookup so the proxy resolves all hostnames to 127.0.0.1.
        // Must handle { all: true } (Node 24+) which expects an array result.
        dnsLookup: localhostDnsLookup,
        allowPrivateDestinationsForTests: true,
      });
      await proxy.start();

      proxy.hosts.addHost('test-passthrough.example.com');

      // Send a plain HTTP proxy request via the proxy UDS
      const { statusCode, body } = await new Promise<{ statusCode: number; body: string }>((resolve, reject) => {
        const req = http.request(
          {
            socketPath,
            method: 'GET',
            path: `http://test-passthrough.example.com:${upstreamPort}/test/path`,
          },
          (res) => {
            let data = '';
            res.on('data', (chunk: Buffer) => (data += chunk.toString()));
            res.on('end', () => resolve({ statusCode: res.statusCode ?? 0, body: data }));
          },
        );
        req.on('error', reject);
        req.end();
      });

      expect(statusCode).toBe(200);
      const parsed = JSON.parse(body);
      expect(parsed.ok).toBe(true);
      expect(parsed.path).toBe('/test/path');
      expect(parsed.method).toBe('GET');
    } finally {
      upstream.close();
    }
  });

  it('still screens the resolved address when only the resolver seam is supplied', async () => {
    // The negative twin of the test above: substituting the resolver must not
    // silently disable the address policy, so the same loopback answer is now
    // refused rather than forwarded.
    const upstream = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    const upstreamPort = await new Promise<number>((resolve) => {
      upstream.listen(0, '127.0.0.1', () => {
        resolve((upstream.address() as import('node:net').AddressInfo).port);
      });
    });

    try {
      proxy = createMitmProxy({ socketPath, ca, providers: [], dnsLookup: localhostDnsLookup });
      await proxy.start();
      proxy.hosts.addHost('test-passthrough.example.com');

      const { statusCode, body } = await new Promise<{ statusCode: number; body: string }>((resolve, reject) => {
        const req = http.request(
          {
            socketPath,
            method: 'GET',
            path: `http://test-passthrough.example.com:${upstreamPort}/test/path`,
          },
          (res) => {
            let data = '';
            res.on('data', (chunk: Buffer) => (data += chunk.toString()));
            res.on('end', () => resolve({ statusCode: res.statusCode ?? 0, body: data }));
          },
        );
        req.on('error', reject);
        req.end();
      });

      expect(statusCode).toBe(502);
      expect(body).toMatch(/non-public address/u);
    } finally {
      upstream.close();
    }
  });

  it('contains a synchronous plain-HTTP transport rejection and keeps serving requests', async () => {
    const rejectingTransport: OutboundTransport = {
      kind: 'direct',
      addressGuard: 'local-resolver',
      request() {
        throw new Error('synchronous destination rejection');
      },
    };
    proxy = createMitmProxy({ socketPath, ca, providers: [], outboundTransport: rejectingTransport });
    await proxy.start();
    proxy.hosts.addHost('rejected.example.com');

    const request = (path: string): Promise<{ statusCode: number; body: string }> =>
      new Promise((resolve, reject) => {
        const req = http.request({ socketPath, method: 'GET', path }, (res) => {
          let body = '';
          res.on('data', (chunk: Buffer) => (body += chunk.toString()));
          res.on('end', () => resolve({ statusCode: res.statusCode ?? 0, body }));
        });
        req.on('error', reject);
        req.end();
      });

    await expect(request('http://rejected.example.com/path')).resolves.toMatchObject({
      statusCode: 502,
      body: expect.stringContaining('synchronous destination rejection'),
    });
    await expect(request('http://not-approved.example.com/path')).resolves.toMatchObject({ statusCode: 403 });
  });

  it('routes plain HTTP proxy requests to Debian registry hosts through registry validation', async () => {
    const debianRegistry: RegistryConfig = {
      host: 'deb.debian.org',
      displayName: 'Debian',
      type: 'debian',
    };

    // Include a non-Debian registry to verify it is NOT routed through the Debian handler
    const npmRegistry: RegistryConfig = {
      host: 'registry.npmjs.org',
      displayName: 'npm',
      type: 'npm',
    };

    // DENY_ALL_VALIDATOR: every .deb request is denied. This proves the registry
    // validation handler is invoked (not forwardPlainHttpPassthrough) — a raw
    // passthrough would never produce a 403 with a package name in the body.
    proxy = createMitmProxy({
      socketPath,
      ca,
      providers: [],
      registries: [debianRegistry, npmRegistry],
      packageValidation: { validator: DENY_ALL_VALIDATOR },
      allowPrivateNetworkAccess: true,
      dnsLookup: localhostDnsLookup,
    });
    await proxy.start();
    expect(proxy.hosts.addHost('registry.npmjs.org')).toBe(false);

    const fetchStatus = async (url: string): Promise<{ statusCode: number; body: string }> =>
      new Promise((resolve, reject) => {
        const req = http.request({ socketPath, method: 'GET', path: url }, (res) => {
          let data = '';
          res.on('data', (chunk: Buffer) => (data += chunk.toString()));
          res.on('end', () => resolve({ statusCode: res.statusCode ?? 0, body: data }));
        });
        req.on('error', reject);
        req.end();
      });

    // Debian .deb request is blocked by the registry validator (DENY_ALL_VALIDATOR),
    // and the body contains the package name — proving the registry handler ran.
    const deniedDeb = await fetchStatus(
      'http://deb.debian.org/debian/pool/main/l/libssl3/libssl3_3.0.11-1~deb12u2_arm64.deb',
    );
    expect(deniedDeb.statusCode).toBe(403);
    expect(deniedDeb.body).toContain('libssl3');

    // Non-Debian registry (npm) is NOT routed through the Debian handler —
    // plain HTTP to an npm host is still blocked at the allowlist level.
    const npm = await fetchStatus('http://registry.npmjs.org/express');
    expect(npm.statusCode).toBe(403);
    await expect(sendWsUpgrade(socketPath, 'registry.npmjs.org', 80, '/ws')).rejects.toThrow(/403/u);

    // Unknown host: still blocked at the allowlist level.
    const unknown = await fetchStatus('http://evil.example.com/malware');
    expect(unknown.statusCode).toBe(403);

    // Out-of-range port (>65535) is rejected by the URL parser before routing.
    const badPort = await fetchStatus('http://deb.debian.org:99999/debian/dists/bookworm/InRelease');
    expect(badPort.statusCode).toBe(405);
  });

  it('forwards an allowed Debian .deb upstream over HTTPS:443, not the client plain-HTTP port', async () => {
    // Regression guard for #329: the registry proxy re-originates TLS to the
    // mirror (forwardToUpstream → https.request), so the plain-HTTP apt path
    // (client :80) must forward upstream on :443. Passing the client's :80 here
    // would point https.request at a non-TLS port and 502 every allowed package
    // and metadata fetch — silently breaking apt. Spy on https.request to assert
    // the upstream target without hitting the network.
    const https = await import('node:https');
    const { PassThrough } = await import('node:stream');
    const captured: { hostname?: unknown; port?: unknown } = {};
    // One-shot override: the single upstream forward this test triggers is
    // intercepted (no network); all other https.request calls fall back to the
    // call-through default installed by vi.mock above.
    vi.mocked(https.request).mockImplementationOnce((...args: unknown[]): http.ClientRequest => {
      const opts = (args[0] ?? {}) as { hostname?: unknown; port?: unknown };
      captured.hostname = opts.hostname;
      captured.port = opts.port;
      const fake = new PassThrough() as unknown as http.ClientRequest;
      (fake as unknown as { setTimeout: () => void }).setTimeout = () => {};
      // Complete deterministically without a real socket: emit 'error' so
      // forwardToUpstream resolves with a 502 and the client request ends.
      setImmediate(() => fake.emit('error', new Error('mock upstream')));
      return fake;
    });

    const debianRegistry: RegistryConfig = { host: 'deb.debian.org', displayName: 'Debian', type: 'debian' };
    proxy = createMitmProxy({
      socketPath,
      ca,
      providers: [],
      registries: [debianRegistry],
      // quarantineDays: 0 + no denylist ⇒ the .deb is allowed and forwarded upstream.
      packageValidation: { validator: createPackageValidator({ quarantineDays: 0 }) },
    });
    await proxy.start();

    await new Promise<void>((resolve, reject) => {
      const req = http.request(
        {
          socketPath,
          method: 'GET',
          path: 'http://deb.debian.org/debian/pool/main/l/libssl3/libssl3_3.0.11-1~deb12u2_arm64.deb',
        },
        (res) => {
          res.on('data', () => {});
          res.on('end', () => resolve());
        },
      );
      req.on('error', reject);
      req.end();
    });

    // The upstream fetch must target the mirror over HTTPS, not the client's :80.
    expect(captured.hostname).toBe('deb.debian.org');
    expect(captured.port).toBe(443);
  });

  it('performs TLS handshake with CA-signed cert for allowed host', async () => {
    proxy = createMitmProxy({
      socketPath,
      ca,
      providers: [{ config: testProvider, fakeKey, realKey }],
    });
    await proxy.start();

    const { socket } = await sendConnect(socketPath, 'api.test.com', 443);
    expect(socket).not.toBeNull();

    // TLS handshake should succeed with our CA
    const tlsSocket = await new Promise<tls.TLSSocket>((resolve, reject) => {
      const tls_ = tls.connect(
        {
          socket: socket!,
          servername: 'api.test.com',
          ca: ca.certPem,
        },
        () => resolve(tls_),
      );
      tls_.on('error', reject);
    });

    expect(tlsSocket.authorized).toBe(true);
    tlsSocket.destroy();
  });

  it('renews leaf cert when cached cert is near expiry', async () => {
    proxy = createMitmProxy({
      socketPath,
      ca,
      providers: [{ config: testProvider, fakeKey, realKey }],
    });
    await proxy.start();

    // First connection — generates and caches a leaf cert
    const { socket: s1 } = await sendConnect(socketPath, 'api.test.com', 443);
    const tls1 = await new Promise<tls.TLSSocket>((resolve, reject) => {
      const t = tls.connect({ socket: s1!, servername: 'api.test.com', ca: ca.certPem }, () => resolve(t));
      t.on('error', reject);
    });
    const cert1 = tls1.getPeerCertificate();
    tls1.destroy();

    // Advance time past the renewal margin (23h+) so the cached cert is stale
    const realNow = Date.now;
    Date.now = () => realNow.call(Date) + 23.5 * 60 * 60 * 1000;

    let tls2: tls.TLSSocket | undefined;
    try {
      // Second connection — should get a freshly generated cert, not the expired cached one
      const { socket: s2 } = await sendConnect(socketPath, 'api.test.com', 443);
      tls2 = await new Promise<tls.TLSSocket>((resolve, reject) => {
        // Node's TLS verifier reads the operating-system clock rather than the
        // mocked Date.now used to age the cache. Certificate-chain validation
        // is covered by the preceding handshake test; this connection only
        // needs the renewed peer certificate so we can compare serials.
        const t = tls.connect(
          { socket: s2!, servername: 'api.test.com', ca: ca.certPem, rejectUnauthorized: false },
          () => resolve(t),
        );
        t.on('error', reject);
      });
      const cert2 = tls2.getPeerCertificate();
      // The serial numbers should differ — proves the cert was regenerated
      expect(cert2.serialNumber).not.toBe(cert1.serialNumber);
    } finally {
      tls2?.destroy();
      Date.now = realNow;
    }
  });

  it('blocks requests to disallowed endpoints', async () => {
    proxy = createMitmProxy({
      socketPath,
      ca,
      providers: [{ config: testProvider, fakeKey, realKey }],
    });
    await proxy.start();

    const { socket } = await sendConnect(socketPath, 'api.test.com', 443);
    expect(socket).not.toBeNull();

    const response = await makeHttpsRequest(socket!, ca, 'api.test.com', {
      method: 'POST',
      path: '/v1/other-endpoint',
      headers: { 'x-api-key': fakeKey },
    });

    expect(response.statusCode).toBe(403);
    expect(response.body).toContain('not an allowed endpoint');
  });

  it('passes through requests with non-sentinel key (agent own credential)', async () => {
    proxy = createMitmProxy({
      socketPath,
      ca,
      providers: [{ config: testProvider, fakeKey, realKey }],
    });
    await proxy.start();

    const { socket } = await sendConnect(socketPath, 'api.test.com', 443);
    expect(socket).not.toBeNull();

    const response = await makeHttpsRequest(socket!, ca, 'api.test.com', {
      method: 'POST',
      path: '/v1/messages',
      headers: { 'x-api-key': 'agent-own-key' },
    });

    // Non-sentinel key is passed through unchanged; 502 because no real upstream
    expect(response.statusCode).toBe(502);
  });

  it('forwards requests with no API key header (unauthenticated endpoint)', async () => {
    proxy = createMitmProxy({
      socketPath,
      ca,
      providers: [{ config: testProvider, fakeKey, realKey }],
    });
    await proxy.start();

    const { socket } = await sendConnect(socketPath, 'api.test.com', 443);
    expect(socket).not.toBeNull();

    const response = await makeHttpsRequest(socket!, ca, 'api.test.com', {
      method: 'POST',
      path: '/v1/messages',
      headers: {},
    });

    // No API key header → treated as unauthenticated, forwarded upstream
    // (502 because no real upstream exists in the test)
    expect(response.statusCode).toBe(502);
  });

  it.each([
    [fakeKey, `Bearer ${fakeKey}`, realKey, undefined],
    [fakeKey, 'Bearer agent-own-token', realKey, 'Bearer agent-own-token'],
    ['agent-own-key', `Bearer ${fakeKey}`, 'agent-own-key', `Bearer ${fakeKey}`],
    [undefined, `Bearer ${fakeKey}`, undefined, `Bearer ${fakeKey}`],
  ])(
    'removes only a duplicate managed bearer after swapping header key (%s, %s)',
    async (primaryKey, bearer, expectedKey, expectedBearer) => {
      let seenHeaders: http.IncomingHttpHeaders | undefined;
      const upstream = http.createServer((req, res) => {
        seenHeaders = req.headers;
        res.writeHead(200);
        res.end('ok');
      });
      const upstreamPort = await new Promise<number>((resolve) => {
        upstream.listen(0, '127.0.0.1', () => {
          resolve((upstream.address() as import('node:net').AddressInfo).port);
        });
      });
      try {
        proxy = createMitmProxy({
          socketPath,
          ca,
          providers: [
            {
              config: {
                ...testProvider,
                upstreamTarget: { hostname: '127.0.0.1', port: upstreamPort, pathPrefix: '', useTls: false },
              },
              fakeKey,
              realKey,
            },
          ],
          dnsLookup: localhostDnsLookup,
        });
        await proxy.start();
        const { socket } = await sendConnect(socketPath, 'api.test.com', 443);
        expect(socket).not.toBeNull();
        const response = await makeHttpsRequest(socket!, ca, 'api.test.com', {
          method: 'GET',
          path: '/v1/models',
          headers: { ...(primaryKey === undefined ? {} : { 'x-api-key': primaryKey }), authorization: bearer },
        });
        expect(response.statusCode).toBe(200);
        expect(seenHeaders?.['x-api-key']).toBe(expectedKey);
        expect(seenHeaders?.authorization).toBe(expectedBearer);
      } finally {
        await new Promise<void>((resolve, reject) => {
          upstream.close((error) => (error ? reject(error) : resolve()));
        });
      }
    },
  );

  it('refreshes OAuth tokens and retries bodyless authenticated requests after upstream 401', async () => {
    const seenKeys: string[] = [];
    const upstream = http.createServer((req, res) => {
      seenKeys.push(String(req.headers['x-api-key'] ?? ''));
      if (seenKeys.length === 1) {
        res.writeHead(401, { 'Content-Type': 'text/plain' });
        res.end('expired');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    const upstreamPort = await new Promise<number>((resolve) => {
      upstream.listen(0, '127.0.0.1', () => {
        resolve((upstream.address() as import('node:net').AddressInfo).port);
      });
    });
    const oauthProvider: ProviderConfig = {
      ...testProvider,
      upstreamTarget: { hostname: '127.0.0.1', port: upstreamPort, pathPrefix: '', useTls: false },
    };
    const tokenManager = {
      getValidAccessToken: async () => 'old-real-token',
      handleAuthFailure: async () => 'new-real-token',
    } as OAuthTokenManager;

    try {
      proxy = createMitmProxy({
        socketPath,
        ca,
        providers: [{ config: oauthProvider, fakeKey, realKey: 'old-real-token', tokenManager }],
        dnsLookup: localhostDnsLookup,
      });
      await proxy.start();

      const { socket } = await sendConnect(socketPath, 'api.test.com', 443);
      expect(socket).not.toBeNull();

      const response = await makeHttpsRequest(socket!, ca, 'api.test.com', {
        method: 'GET',
        path: '/v1/models',
        headers: { 'x-api-key': fakeKey },
      });

      expect(response.statusCode).toBe(200);
      expect(seenKeys).toEqual(['old-real-token', 'new-real-token']);
    } finally {
      await new Promise<void>((resolve, reject) => {
        upstream.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });

  it('refreshes OAuth tokens and retries bodyless bearer requests after upstream 401', async () => {
    // Codex's real providers use { type: 'bearer' } key injection, so the
    // bearer + bodyless GET + 401-retry path it actually traverses needs
    // its own coverage (the header-based sibling above does not exercise
    // injectRealKey's bearer branch).
    const seenAuth: string[] = [];
    const upstream = http.createServer((req, res) => {
      seenAuth.push(req.headers['authorization'] ?? '');
      if (seenAuth.length === 1) {
        res.writeHead(401, { 'Content-Type': 'text/plain' });
        res.end('expired');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    const upstreamPort = await new Promise<number>((resolve) => {
      upstream.listen(0, '127.0.0.1', () => {
        resolve((upstream.address() as import('node:net').AddressInfo).port);
      });
    });
    const bearerProvider: ProviderConfig = {
      ...testProvider,
      keyInjection: { type: 'bearer' },
      upstreamTarget: { hostname: '127.0.0.1', port: upstreamPort, pathPrefix: '', useTls: false },
    };
    const tokenManager = {
      getValidAccessToken: async () => 'old-real-token',
      handleAuthFailure: async () => 'new-real-token',
    } as OAuthTokenManager;

    try {
      proxy = createMitmProxy({
        socketPath,
        ca,
        providers: [{ config: bearerProvider, fakeKey, realKey: 'old-real-token', tokenManager }],
        dnsLookup: localhostDnsLookup,
        allowPrivateDestinationsForTests: true,
      });
      await proxy.start();

      const { socket } = await sendConnect(socketPath, 'api.test.com', 443);
      expect(socket).not.toBeNull();

      const response = await makeHttpsRequest(socket!, ca, 'api.test.com', {
        method: 'GET',
        path: '/v1/models',
        headers: { authorization: `Bearer ${fakeKey}` },
      });

      expect(response.statusCode).toBe(200);
      // First attempt carries the swapped real token; after the upstream
      // 401, the proxy refreshes and retries with the new real token — both
      // arrive in the Authorization: Bearer header.
      expect(seenAuth).toEqual(['Bearer old-real-token', 'Bearer new-real-token']);
    } finally {
      await new Promise<void>((resolve, reject) => {
        upstream.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });

  it('stop() cleans up socket file', async () => {
    proxy = createMitmProxy({
      socketPath,
      ca,
      providers: [{ config: testProvider, fakeKey, realKey }],
    });
    await proxy.start();

    expect(existsSync(socketPath)).toBe(true);
    await proxy.stop();
    expect(existsSync(socketPath)).toBe(false);
    proxy = undefined; // Already stopped
  });

  it('handles bearer key injection for OpenAI-style providers', async () => {
    const bearerProvider: ProviderConfig = {
      host: 'api.bearer-test.com',
      displayName: 'Bearer Test',
      allowedEndpoints: [{ method: 'POST', path: '/v1/chat/completions' }],
      keyInjection: { type: 'bearer' },
      fakeKeyPrefix: 'sk-bearer-',
    };
    const bearerFakeKey = 'sk-bearer-fake123';

    proxy = createMitmProxy({
      socketPath,
      ca,
      providers: [{ config: bearerProvider, fakeKey: bearerFakeKey, realKey }],
    });
    await proxy.start();

    const { socket } = await sendConnect(socketPath, 'api.bearer-test.com', 443);
    expect(socket).not.toBeNull();

    // Non-sentinel bearer key is passed through unchanged; 502 because no real upstream
    const response = await makeHttpsRequest(socket!, ca, 'api.bearer-test.com', {
      method: 'POST',
      path: '/v1/chat/completions',
      headers: { authorization: 'Bearer agent-own-key' },
    });

    expect(response.statusCode).toBe(502);
  });

  // --- P0: Crash prevention ---

  it('survives client destroying socket during TLS handshake', async () => {
    proxy = createMitmProxy({
      socketPath,
      ca,
      providers: [{ config: testProvider, fakeKey, realKey }],
    });
    await proxy.start();

    const { socket } = await sendConnect(socketPath, 'api.test.com', 443);
    expect(socket).not.toBeNull();

    // Immediately destroy the raw socket before TLS handshake completes.
    // Without the clientSocket error handler, this would crash the process.
    socket!.destroy();

    // Wait for the proxy to process the socket destruction event
    await waitFor(() => socket!.destroyed);

    // Proxy should still be alive and accepting new connections
    const { statusCode } = await sendConnect(socketPath, 'api.test.com', 443);
    expect(statusCode).toBe(200);
  });

  it('handles upstream response error gracefully', async () => {
    // Verify the proxy survives when the upstream connection fails.
    // We make a request to the proxy which will attempt to connect
    // upstream to api.test.com (which won't resolve correctly), and
    // the proxy should return a 502 or handle the error gracefully.
    proxy = createMitmProxy({
      socketPath,
      ca,
      providers: [{ config: testProvider, fakeKey, realKey }],
    });
    await proxy.start();

    const { socket } = await sendConnect(socketPath, 'api.test.com', 443);
    expect(socket).not.toBeNull();

    // Make a request; the real upstream (api.test.com) won't respond
    // correctly, but what matters is the proxy doesn't crash
    try {
      await makeHttpsRequest(socket!, ca, 'api.test.com', {
        method: 'POST',
        path: '/v1/messages',
        headers: { 'x-api-key': fakeKey, 'content-type': 'application/json' },
        body: '{"test": true}',
      });
    } catch {
      // Connection errors are expected since api.test.com may not resolve
    }

    // Proxy should still be functional -- no delay needed; the upstream error
    // is handled synchronously in the proxy's error callback.
    const { statusCode } = await sendConnect(socketPath, 'api.test.com', 443);
    expect(statusCode).toBe(200);
  });

  // --- P1: Resource leak / cleanup ---

  it('stop() cleanly shuts down with active connections', async () => {
    proxy = createMitmProxy({
      socketPath,
      ca,
      providers: [{ config: testProvider, fakeKey, realKey }],
    });
    await proxy.start();

    // Open several connections to create active sockets
    const sockets: import('node:net').Socket[] = [];
    for (let i = 0; i < 3; i++) {
      const { socket, statusCode } = await sendConnect(socketPath, 'api.test.com', 443);
      expect(statusCode).toBe(200);
      sockets.push(socket!);
    }

    // stop() should complete without hanging or throwing, even with active sockets
    await proxy.stop();
    proxy = undefined; // Already stopped

    // All client sockets should be destroyed
    await waitFor(() => sockets.every((sock) => sock.destroyed));
    for (const sock of sockets) {
      expect(sock.destroyed).toBe(true);
    }
  });

  it('returns 400 for malformed HTTP after TLS handshake', async () => {
    proxy = createMitmProxy({
      socketPath,
      ca,
      providers: [{ config: testProvider, fakeKey, realKey }],
    });
    await proxy.start();

    const { socket } = await sendConnect(socketPath, 'api.test.com', 443);
    expect(socket).not.toBeNull();

    // Perform TLS handshake, then send garbage HTTP
    const response = await new Promise<string>((resolve) => {
      const tlsSocket = tls.connect(
        {
          socket: socket!,
          servername: 'api.test.com',
          ca: ca.certPem,
        },
        () => {
          // Send malformed HTTP that will trigger a clientError
          tlsSocket.write('NOT VALID HTTP\r\n\r\n');

          let data = '';
          tlsSocket.on('data', (chunk) => {
            data += chunk.toString();
          });
          tlsSocket.on('end', () => resolve(data));
          tlsSocket.on('error', () => resolve(data));

          // Timeout fallback in case we get no response
          setTimeout(() => resolve(data), 200);
        },
      );
      tlsSocket.on('error', () => resolve(''));
    });

    // The proxy should respond with 400 Bad Request
    expect(response).toContain('400');
  });

  it('tracks and cleans up raw client sockets on stop()', async () => {
    proxy = createMitmProxy({
      socketPath,
      ca,
      providers: [{ config: testProvider, fakeKey, realKey }],
    });
    await proxy.start();

    // Create a connection but don't do TLS handshake — this tests
    // the gap between CONNECT ack and TLS socket creation
    const { socket } = await sendConnect(socketPath, 'api.test.com', 443);
    expect(socket).not.toBeNull();
    expect(socket!.destroyed).toBe(false);

    // stop() should destroy the raw client socket too
    await proxy.stop();
    proxy = undefined;

    await waitFor(() => socket!.destroyed);
    expect(socket!.destroyed).toBe(true);
  });

  // --- P2: Robustness ---

  it('handles ECONNRESET without crashing', async () => {
    proxy = createMitmProxy({
      socketPath,
      ca,
      providers: [{ config: testProvider, fakeKey, realKey }],
    });
    await proxy.start();

    // Open a CONNECT and do a TLS handshake
    const { socket } = await sendConnect(socketPath, 'api.test.com', 443);
    expect(socket).not.toBeNull();

    const tlsSocket = await new Promise<tls.TLSSocket>((resolve, reject) => {
      const tls_ = tls.connect({ socket: socket!, servername: 'api.test.com', ca: ca.certPem }, () => resolve(tls_));
      tls_.on('error', reject);
    });

    // Force-destroy the underlying socket to trigger ECONNRESET on the proxy side
    tlsSocket.destroy();

    // Wait for the socket destruction to propagate
    await waitFor(() => tlsSocket.destroyed);

    // Proxy should still accept new connections
    const { statusCode } = await sendConnect(socketPath, 'api.test.com', 443);
    expect(statusCode).toBe(200);
  });

  it('removes stale error listener after successful start', async () => {
    proxy = createMitmProxy({
      socketPath,
      ca,
      providers: [{ config: testProvider, fakeKey, realKey }],
    });

    await proxy.start();

    // After successful start, there should be no lingering 'error' listeners
    // from the start() promise. The server's error listeners should only be
    // the default Node.js ones, not the reject callback from the promise.
    // We verify this indirectly: if the stale listener were present and the
    // server emitted an error, it would reject a long-resolved promise
    // (which would be an unhandled rejection). Instead, we just verify that
    // start completed and the proxy is functional.
    const { statusCode } = await sendConnect(socketPath, 'api.test.com', 443);
    expect(statusCode).toBe(200);
  });

  // --- End-to-end strip verification via MitmProxyOptions.agentKind ---
  //
  // Drives a real proxy with a local HTTP upstream, exercises the full
  // TLS-terminate / parse / rewrite / forward path, and asserts on what
  // the upstream actually received. The unit tests on
  // anthropicRequestRewriter cover the strip logic itself; these tests
  // cover the plumbing: that `agentKind` from MitmProxyOptions reaches
  // the rewriter context, and that the rewritten body — not the original —
  // is what flushes upstream.

  /**
   * Stands up a localhost HTTP server that captures the body of each request
   * it receives. Returns the port and a getter for captured bodies.
   */
  async function startCapturingUpstream(): Promise<{
    port: number;
    server: http.Server;
    bodies: () => Buffer[];
  }> {
    const captured: Buffer[] = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        captured.push(Buffer.concat(chunks));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    const port = await new Promise<number>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        resolve((server.address() as import('node:net').AddressInfo).port);
      });
    });
    return { port, server, bodies: () => captured };
  }

  /**
   * Body containing the schedule skill's tools alongside benign ones —
   * the standard fixture for these scenarios.
   */
  const requestBodyWithScheduleTools = JSON.stringify({
    model: 'claude-3',
    messages: [],
    tools: [
      { name: 'Read', input_schema: {} },
      { name: 'ScheduleWakeup', input_schema: {} },
      { name: 'CronCreate', input_schema: {} },
      { name: 'Bash', input_schema: {} },
    ],
  });

  /**
   * Builds a provider that mirrors `anthropicProvider`'s rewrite shape but
   * forwards to a localhost HTTP upstream so the test can capture the body
   * that left the proxy.
   */
  function makeLocalRewriteProvider(upstreamPort: number): ProviderConfig {
    return {
      host: 'api.rewrite-test.com',
      displayName: 'Rewrite Test (e2e)',
      allowedEndpoints: [{ method: 'POST', path: '/v1/messages' }],
      keyInjection: { type: 'header', headerName: 'x-api-key' },
      fakeKeyPrefix: 'sk-rw-',
      requestRewriter: anthropicRequestRewriter,
      rewriteEndpoints: ['/v1/messages'],
      upstreamTarget: { hostname: '127.0.0.1', port: upstreamPort, pathPrefix: '', useTls: false },
    };
  }

  /**
   * Runs the schedule-tool-strip scenario end-to-end. Returns the parsed
   * `tools` array that the upstream actually received.
   */
  async function runScheduleStripScenario(agentKind: AgentKind | undefined): Promise<unknown[]> {
    const { port, server, bodies } = await startCapturingUpstream();
    try {
      proxy = createMitmProxy({
        socketPath,
        ca,
        providers: [{ config: makeLocalRewriteProvider(port), fakeKey: rewriteFakeKey, realKey: rewriteRealKey }],
        dnsLookup: localhostDnsLookup,
        allowPrivateDestinationsForTests: true,
        agentKind,
      });
      await proxy.start();

      const { socket, statusCode: connectStatus } = await sendConnect(socketPath, 'api.rewrite-test.com', 443);
      expect(connectStatus).toBe(200);
      expect(socket).not.toBeNull();

      const response = await makeHttpsRequest(socket!, ca, 'api.rewrite-test.com', {
        method: 'POST',
        path: '/v1/messages',
        headers: { 'x-api-key': rewriteFakeKey, 'content-type': 'application/json' },
        body: requestBodyWithScheduleTools,
      });

      expect(response.statusCode).toBe(200);
      const captured = bodies();
      expect(captured.length).toBe(1);
      const forwarded = JSON.parse(captured[0].toString()) as Record<string, unknown>;
      return forwarded.tools as unknown[];
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  }

  it('strips ScheduleWakeup + CronCreate from upstream body when agentKind=workflow', async () => {
    const forwardedTools = await runScheduleStripScenario('workflow');
    expect(forwardedTools).toEqual([
      { name: 'Read', input_schema: {} },
      { name: 'Bash', input_schema: {} },
    ]);
  });

  it('strips ScheduleWakeup + CronCreate from upstream body when agentKind=batch', async () => {
    const forwardedTools = await runScheduleStripScenario('batch');
    expect(forwardedTools).toEqual([
      { name: 'Read', input_schema: {} },
      { name: 'Bash', input_schema: {} },
    ]);
  });

  it('preserves schedule-skill tools when agentKind=pty', async () => {
    const forwardedTools = await runScheduleStripScenario('pty');
    expect(forwardedTools).toEqual([
      { name: 'Read', input_schema: {} },
      { name: 'ScheduleWakeup', input_schema: {} },
      { name: 'CronCreate', input_schema: {} },
      { name: 'Bash', input_schema: {} },
    ]);
  });

  it('preserves schedule-skill tools when agentKind is unset (default-conservative)', async () => {
    const forwardedTools = await runScheduleStripScenario(undefined);
    expect(forwardedTools).toEqual([
      { name: 'Read', input_schema: {} },
      { name: 'ScheduleWakeup', input_schema: {} },
      { name: 'CronCreate', input_schema: {} },
      { name: 'Bash', input_schema: {} },
    ]);
  });

  it('rejects requests with Content-Encoding on rewrite endpoints', async () => {
    proxy = createMitmProxy({
      socketPath,
      ca,
      providers: [{ config: rewriteProvider, fakeKey: rewriteFakeKey, realKey: rewriteRealKey }],
    });
    await proxy.start();

    const { socket } = await sendConnect(socketPath, 'api.rewrite-test.com', 443);
    expect(socket).not.toBeNull();

    const response = await makeHttpsRequest(socket!, ca, 'api.rewrite-test.com', {
      method: 'POST',
      path: '/v1/messages',
      headers: {
        'x-api-key': rewriteFakeKey,
        'content-type': 'application/json',
        'content-encoding': 'gzip',
      },
      body: 'compressed-bytes-here',
    });

    expect(response.statusCode).toBe(415);
    expect(response.body).toContain('Unsupported Content-Encoding');
  });

  it('handles client request body errors', async () => {
    proxy = createMitmProxy({
      socketPath,
      ca,
      providers: [{ config: testProvider, fakeKey, realKey }],
    });
    await proxy.start();

    const { socket } = await sendConnect(socketPath, 'api.test.com', 443);
    expect(socket).not.toBeNull();

    // Do TLS handshake then send a request with chunked encoding that
    // gets cut off mid-stream to trigger an error on clientReq
    await new Promise<void>((resolve) => {
      const tlsSocket = tls.connect({ socket: socket!, servername: 'api.test.com', ca: ca.certPem }, () => {
        // Send a request with Transfer-Encoding: chunked, then destroy mid-body
        const reqLines = [
          'POST /v1/messages HTTP/1.1',
          'host: api.test.com',
          `x-api-key: ${fakeKey}`,
          'transfer-encoding: chunked',
          '',
          'ff', // claim 255 bytes of chunk data
          '', // but don't send the data
        ].join('\r\n');
        tlsSocket.write(reqLines);

        // Destroy mid-chunk to trigger an error
        setTimeout(() => {
          tlsSocket.destroy();
          resolve();
        }, 5);
      });
      tlsSocket.on('error', () => {});
    });

    // Wait for the socket destruction to propagate before checking proxy health
    await waitFor(() => socket!.destroyed);

    // Proxy should still be alive
    const { statusCode } = await sendConnect(socketPath, 'api.test.com', 443);
    expect(statusCode).toBe(200);
  });

  // --- WebSocket upgrade support ---

  /**
   * Creates a minimal WebSocket echo server using raw Node.js HTTP.
   * Performs the WebSocket handshake manually and echoes text frames back.
   * Returns the server and the port it's listening on.
   */
  async function createWsEchoServer(): Promise<{ server: http.Server; port: number }> {
    const server = http.createServer((_req, res) => {
      res.writeHead(200);
      res.end('not a websocket');
    });

    server.on('upgrade', (req, socket, head) => {
      const key = req.headers['sec-websocket-key'];
      if (!key) {
        socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
        socket.destroy();
        return;
      }

      // Compute the accept key per RFC 6455
      const MAGIC = '258EAFA5-E914-47DA-95CA-5AB5DA085CD6';
      const accept = crypto
        .createHash('sha1')
        .update(key + MAGIC)
        .digest('base64');

      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          `Sec-WebSocket-Accept: ${accept}\r\n` +
          '\r\n',
      );

      if (head.length > 0) {
        // Echo the head buffer as-is (for testing)
        socket.write(head);
      }

      // Simple echo: pipe back any data received
      socket.on('data', (data: Buffer) => {
        socket.write(data);
      });
      socket.on('error', () => {});
    });

    const port = await new Promise<number>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        resolve((server.address() as import('node:net').AddressInfo).port);
      });
    });

    return { server, port };
  }

  /**
   * Sends a WebSocket upgrade request through the proxy via absolute URL
   * (plain HTTP proxy mode), returning the raw socket and response status line.
   */
  function sendWsUpgrade(
    proxySocketPath: string,
    targetHost: string,
    targetPort: number,
    wsPath: string,
  ): Promise<{ socket: import('node:net').Socket; statusLine: string; headers: Record<string, string> }> {
    return new Promise((resolve, reject) => {
      const wsKey = crypto.randomBytes(16).toString('base64');

      const req = http.request({
        socketPath: proxySocketPath,
        method: 'GET',
        path: `http://${targetHost}:${targetPort}${wsPath}`,
        headers: {
          host: `${targetHost}:${targetPort}`,
          upgrade: 'websocket',
          connection: 'Upgrade',
          'sec-websocket-key': wsKey,
          'sec-websocket-version': '13',
        },
      });

      req.on('upgrade', (res, socket) => {
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(res.headers)) {
          if (typeof v === 'string') headers[k] = v;
        }
        resolve({
          socket,
          statusLine: `HTTP/${res.httpVersion} ${res.statusCode} ${res.statusMessage}`,
          headers,
        });
      });

      req.on('response', (res) => {
        reject(new Error(`Expected upgrade but got response: ${res.statusCode}`));
        res.resume();
      });

      req.on('error', reject);
      req.end();
    });
  }

  it('bridges plain HTTP WebSocket upgrade through proxy', async () => {
    const { server: wsServer, port: wsPort } = await createWsEchoServer();

    try {
      proxy = createMitmProxy({
        socketPath,
        ca,
        providers: [],
        dnsLookup: localhostDnsLookup,
        allowPrivateNetworkAccess: true,
      });
      await proxy.start();
      proxy.hosts.addHost('ws-echo.example.com');

      const { socket, headers } = await sendWsUpgrade(socketPath, 'ws-echo.example.com', wsPort, '/echo');

      // Verify we got a proper WebSocket handshake response
      expect(headers['upgrade'].toLowerCase()).toBe('websocket');
      expect(headers['connection'].toLowerCase()).toBe('upgrade');
      expect(headers['sec-websocket-accept']).toBeDefined();

      // Test bidirectional data flow by sending raw bytes and checking the echo
      const testPayload = Buffer.from([0x81, 0x05, 0x48, 0x65, 0x6c, 0x6c, 0x6f]); // "Hello" WS text frame
      const echoed = await new Promise<Buffer>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('Echo timeout')), 2000);
        socket.once('data', (data: Buffer) => {
          clearTimeout(timeout);
          resolve(data);
        });
        socket.write(testPayload);
      });

      expect(echoed).toEqual(testPayload);
      socket.destroy();
    } finally {
      wsServer.close();
    }
  });

  it('returns 403 for WebSocket upgrade to non-passthrough domain', async () => {
    proxy = createMitmProxy({
      socketPath,
      ca,
      providers: [],
    });
    await proxy.start();

    // Try WebSocket upgrade to a domain not in the passthrough list
    const result = await new Promise<{ destroyed: boolean; data: string }>((resolve) => {
      const wsKey = crypto.randomBytes(16).toString('base64');

      const req = http.request({
        socketPath,
        method: 'GET',
        path: 'http://evil.example.com:8080/ws',
        headers: {
          host: 'evil.example.com:8080',
          upgrade: 'websocket',
          connection: 'Upgrade',
          'sec-websocket-key': wsKey,
          'sec-websocket-version': '13',
        },
      });

      req.on('upgrade', (_res, socket) => {
        let data = '';
        socket.on('data', (chunk: Buffer) => (data += chunk.toString()));
        socket.on('close', () => resolve({ destroyed: true, data }));
      });

      req.on('response', (res) => {
        let data = '';
        res.on('data', (chunk: Buffer) => (data += chunk.toString()));
        res.on('end', () => resolve({ destroyed: false, data }));
      });

      // The proxy writes a raw 403 response to the socket, which the HTTP
      // client receives as a normal response (not an upgrade).
      req.on('error', () => resolve({ destroyed: true, data: '' }));
      req.end();
    });

    // The proxy should reject with 403 - either as a response or by destroying the socket
    expect(result.destroyed || result.data.includes('Forbidden') || result.data === '').toBe(true);
  });

  it('contains a synchronous WebSocket transport rejection and keeps serving requests', async () => {
    const rejectingTransport: OutboundTransport = {
      kind: 'direct',
      addressGuard: 'local-resolver',
      request() {
        throw new Error('synchronous WebSocket destination rejection');
      },
    };
    proxy = createMitmProxy({ socketPath, ca, providers: [], outboundTransport: rejectingTransport });
    await proxy.start();
    proxy.hosts.addHost('rejected-ws.example.com');

    const statusCode = await new Promise<number>((resolve, reject) => {
      const req = http.request({
        socketPath,
        method: 'GET',
        path: 'http://rejected-ws.example.com/ws',
        headers: {
          host: 'rejected-ws.example.com',
          upgrade: 'websocket',
          connection: 'Upgrade',
          'sec-websocket-key': crypto.randomBytes(16).toString('base64'),
          'sec-websocket-version': '13',
        },
      });
      req.on('response', (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('upgrade', (_res, socket) => {
        socket.destroy();
        reject(new Error('unexpected WebSocket upgrade'));
      });
      req.on('error', reject);
      req.end();
    });
    expect(statusCode).toBe(502);

    const health = await new Promise<number>((resolve, reject) => {
      const req = http.request({ socketPath, method: 'GET', path: 'http://not-approved.example.com/path' }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', reject);
      req.end();
    });
    expect(health).toBe(403);
  });

  it.each([false, true])('requires domain approval and gates private HTTP with flag=%s', async (enabled) => {
    let hits = 0;
    const server = http.createServer((_req, res) => {
      hits++;
      res.end('private-ok');
    });
    const port = await new Promise<number>((resolve) =>
      server.listen(0, '127.0.0.1', () => {
        resolve((server.address() as import('node:net').AddressInfo).port);
      }),
    );
    try {
      proxy = createMitmProxy({
        socketPath,
        ca,
        providers: [],
        dnsLookup: localhostDnsLookup,
        allowPrivateNetworkAccess: enabled,
      });
      await proxy.start();
      const request = () =>
        new Promise<number>((resolve, reject) => {
          const req = http.get({ socketPath, path: `http://linux.localdomain:${port}/` }, (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode ?? 0));
          });
          req.on('error', reject);
        });
      expect(await request()).toBe(403);
      const denied = await sendConnect(socketPath, 'linux.localdomain', port);
      denied.socket?.destroy();
      expect(denied.statusCode).toBe(403);
      proxy.hosts.addHost('linux.localdomain');
      expect(await request()).toBe(enabled ? 200 : 502);
      expect(hits).toBe(enabled ? 1 : 0);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it.each([
    '169.254.169.254',
    '169.254.169.254.',
    '100.100.100.200',
    '100.100.100.200.',
    'metadata.google.internal',
    'METADATA.GOOGLE.INTERNAL.',
  ])('blocks metadata CONNECT authority %s with private networking enabled', async (hostname) => {
    vi.stubEnv('IRONCURTAIN_MITM_ALLOW_ALL_HOSTS', '1');
    try {
      proxy = createMitmProxy({
        socketPath,
        ca,
        providers: [],
        dnsLookup: localhostDnsLookup,
        allowPrivateNetworkAccess: true,
      });
      await proxy.start();
      const { socket, statusCode } = await sendConnect(socketPath, hostname, 80);
      socket?.destroy();
      expect(statusCode).toBe(403);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('forwards plain HTTP through CONNECT tunnel to passthrough domain', async () => {
    // Create a simple HTTP server that responds to /health
    const httpServer = http.createServer((req, res) => {
      if (req.url === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok' }));
      } else {
        res.writeHead(404);
        res.end();
      }
    });

    const httpPort = await new Promise<number>((resolve) => {
      httpServer.listen(0, '127.0.0.1', () => {
        resolve((httpServer.address() as import('node:net').AddressInfo).port);
      });
    });

    try {
      proxy = createMitmProxy({
        socketPath,
        ca,
        providers: [],
        dnsLookup: localhostDnsLookup,
        allowPrivateNetworkAccess: true,
      });
      await proxy.start();
      proxy.hosts.addHost('passthrough-http.example.com');

      // Establish CONNECT tunnel
      const { socket, statusCode } = await sendConnect(socketPath, 'passthrough-http.example.com', httpPort);
      expect(statusCode).toBe(200);
      expect(socket).not.toBeNull();

      // Send plain HTTP through the tunnel (no TLS)
      const response = await new Promise<string>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('Tunnel timeout')), 3000);
        let data = '';
        socket!.on('data', (chunk: Buffer) => {
          data += chunk.toString();
          // Check if we've received the full response
          if (data.includes('\r\n\r\n') && data.includes('}')) {
            clearTimeout(timeout);
            resolve(data);
          }
        });
        socket!.on('error', (err) => {
          clearTimeout(timeout);
          reject(err);
        });
        socket!.write('GET /health HTTP/1.1\r\nHost: passthrough-http.example.com\r\nConnection: close\r\n\r\n');
      });

      expect(response).toContain('200 OK');
      expect(response).toContain('"status":"ok"');
      socket!.destroy();
    } finally {
      httpServer.close();
    }
  });

  it('refuses a passthrough CONNECT whose host resolves to a private address instead of tunneling it', async () => {
    // Same shape as the tunnel test above, minus the address-policy opt-in: a
    // reachable loopback listener proves the refusal is the resolver's doing
    // and not a dead upstream.
    const httpServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok' }));
    });
    const httpPort = await new Promise<number>((resolve) => {
      httpServer.listen(0, '127.0.0.1', () => {
        resolve((httpServer.address() as import('node:net').AddressInfo).port);
      });
    });

    try {
      proxy = createMitmProxy({
        socketPath,
        ca,
        providers: [],
        // A resolver seam without `allowPrivateDestinationsForTests`: the
        // answers it returns are still screened.
        dnsLookup: localhostDnsLookup,
      });
      await proxy.start();
      proxy.hosts.addHost('rebind-passthrough.example.com');

      const { socket, statusCode } = await sendConnect(socketPath, 'rebind-passthrough.example.com', httpPort);
      // The CONNECT is acknowledged before the upstream dial, per standard
      // proxy behavior; the refusal shows up as a tunnel that relays nothing.
      expect(statusCode).toBe(200);
      expect(socket).not.toBeNull();

      const relayed = await new Promise<string>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('tunnel neither relayed nor closed')), 3000);
        let data = '';
        socket!.on('data', (chunk: Buffer) => {
          data += chunk.toString();
        });
        socket!.on('error', () => undefined);
        socket!.on('close', () => {
          clearTimeout(timeout);
          resolve(data);
        });
        socket!.write('GET /health HTTP/1.1\r\nHost: rebind-passthrough.example.com\r\nConnection: close\r\n\r\n');
      });

      expect(relayed).toBe('');
    } finally {
      httpServer.close();
    }
  });

  it.each([new Error('synchronous TLS destination rejection'), 'non-Error TLS destination rejection'])(
    'contains synchronous TLS passthrough rejection %s and keeps serving requests',
    async (error) => {
      const rejectingTransport: OutboundTransport = {
        kind: 'fixed-parent-proxy',
        addressGuard: 'local-resolver',
        request() {
          // eslint-disable-next-line @typescript-eslint/only-throw-error -- exercise non-Error transport failures
          throw error;
        },
      };
      proxy = createMitmProxy({ socketPath, ca, providers: [], outboundTransport: rejectingTransport });
      await proxy.start();
      proxy.hosts.addHost('rejected-tls.example.com');
      for (let attempt = 0; attempt < 2; attempt++) {
        const { socket, statusCode } = await sendConnect(socketPath, 'rejected-tls.example.com', 443);
        expect(statusCode).toBe(200);
        if (!socket) throw new Error('CONNECT did not return a socket');
        const response = await makeHttpsRequest(socket, ca, 'rejected-tls.example.com', { path: '/' });
        expect(response.statusCode).toBe(502);
        expect(response.body).toContain(error instanceof Error ? error.message : error);
      }
      const denied = await sendConnect(socketPath, 'not-approved.example.com', 443);
      denied.socket?.destroy();
      expect(denied.statusCode).toBe(403);
    },
  );

  it('MITMs nested HTTPS passthrough and uses only the fixed parent transport', async () => {
    const received: DestinationBoundRequest[] = [];
    const upstream = http.createServer((req, res) => {
      expect(req.url).toBe('/health');
      res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
      res.end(JSON.stringify({ route: 'fixed-parent' }));
    });
    const upstreamPort = await new Promise<number>((resolve) => {
      upstream.listen(0, '127.0.0.1', () => {
        resolve((upstream.address() as import('node:net').AddressInfo).port);
      });
    });
    const fixedParentTransport: OutboundTransport = {
      kind: 'fixed-parent-proxy',
      addressGuard: 'local-resolver',
      request(request, onResponse) {
        received.push(request);
        return http.request(
          {
            hostname: '127.0.0.1',
            port: upstreamPort,
            method: request.method,
            path: request.path,
            headers: { ...request.headers, host: 'fixed-parent.test' },
          },
          onResponse,
        );
      },
    };

    try {
      proxy = createMitmProxy({
        socketPath,
        ca,
        providers: [],
        outboundTransport: fixedParentTransport,
      });
      await proxy.start();
      proxy.hosts.addHost('nested-passthrough.example.com');

      const { socket, statusCode } = await sendConnect(socketPath, 'nested-passthrough.example.com', 443);
      expect(statusCode).toBe(200);
      expect(socket).not.toBeNull();

      // This TLS handshake could not succeed if the proxy had retained its
      // direct-mode raw TCP tunnel: the only local upstream speaks HTTP.
      const response = await makeHttpsRequest(socket!, ca, 'nested-passthrough.example.com', {
        path: '/health',
      });
      expect(response.statusCode).toBe(200);
      expect(response.body).toContain('fixed-parent');
      expect(received).toHaveLength(1);
      expect(received[0]).toMatchObject({
        destination: { protocol: 'https:', hostname: 'nested-passthrough.example.com', port: 443 },
        method: 'GET',
        path: '/health',
      });
    } finally {
      upstream.close();
    }
  });

  it('forwards WebSocket upgrade through CONNECT tunnel to passthrough domain', async () => {
    const { server: wsServer, port: wsPort } = await createWsEchoServer();

    try {
      proxy = createMitmProxy({
        socketPath,
        ca,
        providers: [],
        dnsLookup: localhostDnsLookup,
        allowPrivateNetworkAccess: true,
      });
      await proxy.start();
      proxy.hosts.addHost('ws-tunnel.example.com');

      // Establish CONNECT tunnel
      const { socket, statusCode } = await sendConnect(socketPath, 'ws-tunnel.example.com', wsPort);
      expect(statusCode).toBe(200);
      expect(socket).not.toBeNull();

      // Send WebSocket upgrade through the raw tunnel
      const wsKey = crypto.randomBytes(16).toString('base64');
      const upgradeResponse = await new Promise<string>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('Upgrade timeout')), 3000);
        let data = '';
        socket!.on('data', (chunk: Buffer) => {
          data += chunk.toString();
          if (data.includes('\r\n\r\n')) {
            clearTimeout(timeout);
            resolve(data);
          }
        });
        socket!.write(
          `GET /echo HTTP/1.1\r\nHost: ws-tunnel.example.com:${wsPort}\r\n` +
            `Upgrade: websocket\r\nConnection: Upgrade\r\n` +
            `Sec-WebSocket-Key: ${wsKey}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
        );
      });

      expect(upgradeResponse).toContain('101 Switching Protocols');
      expect(upgradeResponse.toLowerCase()).toContain('upgrade: websocket');

      // Test bidirectional data flow through the tunnel
      const testPayload = Buffer.from([0x81, 0x05, 0x48, 0x65, 0x6c, 0x6c, 0x6f]); // "Hello" WS frame
      const echoed = await new Promise<Buffer>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('Echo timeout')), 2000);
        socket!.once('data', (chunk: Buffer) => {
          clearTimeout(timeout);
          resolve(chunk);
        });
        socket!.write(testPayload);
      });

      expect(echoed).toEqual(testPayload);
      socket!.destroy();
    } finally {
      wsServer.close();
    }
  });

  it('closes idle upstream sockets on stop without waiting for keep-alive expiry', async () => {
    const connections = new Set<Socket>();
    const upstream = http.createServer((_req, res) => res.end('pooled-ok'));
    upstream.keepAliveTimeout = 60_000;
    upstream.on('connection', (socket) => {
      connections.add(socket);
      socket.on('close', () => connections.delete(socket));
    });
    const port = await new Promise<number>((resolve) =>
      upstream.listen(0, '127.0.0.1', () => {
        resolve((upstream.address() as import('node:net').AddressInfo).port);
      }),
    );
    try {
      proxy = createMitmProxy({
        socketPath,
        ca,
        providers: [],
        dnsLookup: localhostDnsLookup,
        allowPrivateNetworkAccess: true,
      });
      await proxy.start();
      proxy.hosts.addHost('linux.localdomain');
      await new Promise<void>((resolve, reject) => {
        const request = http.get({ socketPath, path: `http://linux.localdomain:${port}/` }, (res) => {
          res.resume();
          res.once('end', resolve);
          res.once('error', reject);
        });
        request.once('error', reject);
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(connections.size).toBe(1);
      await proxy.stop();
      proxy = undefined;
      await waitFor(() => connections.size === 0, { timeoutMs: 1_000 });
    } finally {
      upstream.closeAllConnections();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });

  it('leaves injected transport cleanup to its owner on stop', async () => {
    const destroy = vi.fn();
    const transport: OutboundTransport = {
      kind: 'fixed-parent-proxy',
      addressGuard: 'local-resolver',
      destroy,
      request() {
        throw new Error('unused transport');
      },
    };
    proxy = createMitmProxy({ socketPath, ca, providers: [], outboundTransport: transport });
    await proxy.start();
    await proxy.stop();
    proxy = undefined;
    expect(destroy).not.toHaveBeenCalled();
  });

  it('cleans up active WebSocket connections on stop()', async () => {
    const { server: wsServer, port: wsPort } = await createWsEchoServer();

    try {
      proxy = createMitmProxy({
        socketPath,
        ca,
        providers: [],
        dnsLookup: localhostDnsLookup,
        allowPrivateDestinationsForTests: true,
      });
      await proxy.start();
      proxy.hosts.addHost('ws-echo.example.com');

      const { socket } = await sendWsUpgrade(socketPath, 'ws-echo.example.com', wsPort, '/echo');

      expect(socket.destroyed).toBe(false);

      // Stop the proxy - should destroy the WebSocket connections
      await proxy.stop();
      proxy = undefined;

      await waitFor(() => socket.destroyed);
      expect(socket.destroyed).toBe(true);
    } finally {
      wsServer.close();
    }
  });

  describe('IRONCURTAIN_MITM_ALLOW_ALL_HOSTS escape hatch', () => {
    const ENV_KEY = 'IRONCURTAIN_MITM_ALLOW_ALL_HOSTS';
    let savedEnv: string | undefined;

    beforeEach(() => {
      savedEnv = process.env[ENV_KEY];
      delete process.env[ENV_KEY];
    });

    afterEach(() => {
      if (savedEnv === undefined) delete process.env[ENV_KEY];
      else process.env[ENV_KEY] = savedEnv;
    });

    it('allows CONNECT to an unknown host when set', async () => {
      process.env[ENV_KEY] = '1';
      proxy = createMitmProxy({
        socketPath,
        ca,
        providers: [{ config: testProvider, fakeKey, realKey }],
      });
      await proxy.start();

      const { socket, statusCode } = await sendConnect(socketPath, 'random.example.com', 443);
      expect(statusCode).toBe(200);
      socket?.destroy();
    });

    it('denies CONNECT to an unknown host when unset (default)', async () => {
      proxy = createMitmProxy({
        socketPath,
        ca,
        providers: [{ config: testProvider, fakeKey, realKey }],
      });
      await proxy.start();

      const { socket, statusCode } = await sendConnect(socketPath, 'random.example.com', 443);
      expect(statusCode).toBe(403);
      socket?.destroy();
    });

    it('still routes provider CONNECT through MITM (not wildcard tunnel) when set', async () => {
      process.env[ENV_KEY] = '1';
      proxy = createMitmProxy({
        socketPath,
        ca,
        providers: [{ config: testProvider, fakeKey, realKey }],
      });
      await proxy.start();

      const { socket, statusCode } = await sendConnect(socketPath, 'api.test.com', 443);
      expect(statusCode).toBe(200);
      expect(socket).not.toBeNull();

      // If MITM is active (provider path), the proxy presents a CA-signed cert
      // for api.test.com. If the wildcard wrongly took over the provider host,
      // this would be a raw TCP tunnel to nowhere and the TLS handshake would fail.
      await new Promise<void>((resolve, reject) => {
        const tlsSocket = tls.connect(
          {
            socket: socket!,
            servername: 'api.test.com',
            ca: ca.certPem,
          },
          () => {
            tlsSocket.destroy();
            resolve();
          },
        );
        tlsSocket.on('error', reject);
      });
    });

    it('accepts "true" as well as "1"', async () => {
      process.env[ENV_KEY] = 'true';
      proxy = createMitmProxy({
        socketPath,
        ca,
        providers: [{ config: testProvider, fakeKey, realKey }],
      });
      await proxy.start();

      const { socket, statusCode } = await sendConnect(socketPath, 'random.example.com', 443);
      expect(statusCode).toBe(200);
      socket?.destroy();
    });

    it('denies passthrough to an unlisted host on a registry-egress listener, even when set', async () => {
      // An egress listener has no providers and no registries, so *every* host
      // would be wildcard-eligible. Passthrough must not exist in that mode:
      // the tunnel never consults the guard, so a wildcard tunnel here would be
      // an unmediated route around the frozen manifest.
      process.env[ENV_KEY] = '1';
      let upstreamCalls = 0;
      const unreachableTransport: OutboundTransport = {
        // `direct` is the kind that would have selected the raw tunnel branch.
        kind: 'direct',
        addressGuard: 'local-resolver',
        request() {
          upstreamCalls += 1;
          throw new Error('an egress listener must not reach upstream for an unlisted host');
        },
      };
      proxy = createMitmProxy({
        socketPath,
        ca,
        providers: [],
        registryEgress: { guard: createRegistryEgressGuard({ mode: 'disabled' }) },
        outboundTransport: unreachableTransport,
      });
      await proxy.start();

      const { socket, statusCode } = await sendConnect(socketPath, 'random.example.com', 443);
      // Registry mode rejects an unlisted CONNECT before acknowledging a
      // tunnel, creating a TLS context/certificate, or contacting upstream.
      expect(statusCode).toBe(403);
      // Node may surface the client Socket object even for a non-2xx CONNECT
      // response. That is not an acknowledged tunnel; require it to close.
      if (socket !== null) await waitFor(() => socket.destroyed);

      const plainHttp = await sendPlainHttpRequest(socketPath, 'http://random.example.com/');
      expect(plainHttp.statusCode).toBe(403);
      expect(plainHttp.body).toBe('Forbidden: The IronCurtain registry-egress proxy requires HTTPS.\n');
      expect(upstreamCalls).toBe(0);
    });

    it('routes mixed-case provider CONNECT through MITM (case-insensitive allowlist)', async () => {
      // The provider is registered as `api.test.com`. A CONNECT request with
      // the host in mixed case must match the allowlist and go through MITM —
      // not fall through to the wildcard tunnel and bypass key/endpoint checks.
      process.env[ENV_KEY] = '1';
      proxy = createMitmProxy({
        socketPath,
        ca,
        providers: [{ config: testProvider, fakeKey, realKey }],
      });
      await proxy.start();

      const { socket, statusCode } = await sendConnect(socketPath, 'API.TEST.COM', 443);
      expect(statusCode).toBe(200);
      expect(socket).not.toBeNull();

      // Confirm the MITM path (not raw tunnel) by completing a TLS handshake
      // against the proxy's CA-signed cert for api.test.com.
      await new Promise<void>((resolve, reject) => {
        const tlsSocket = tls.connect(
          {
            socket: socket!,
            servername: 'api.test.com',
            ca: ca.certPem,
          },
          () => {
            tlsSocket.destroy();
            resolve();
          },
        );
        tlsSocket.on('error', reject);
      });
    });

    it('treats mixed-case provider host as allowed even with wildcard off', async () => {
      // Sanity check that case normalization works for the default allowlist
      // path too — not just under the wildcard. Without normalization, this
      // CONNECT would 403 because providersByHost is keyed by `api.test.com`.
      proxy = createMitmProxy({
        socketPath,
        ca,
        providers: [{ config: testProvider, fakeKey, realKey }],
      });
      await proxy.start();

      const { socket, statusCode } = await sendConnect(socketPath, 'API.TEST.COM', 443);
      expect(statusCode).toBe(200);
      socket?.destroy();
    });

    it('forwards plain HTTP proxy requests to unknown hosts when set', async () => {
      const httpServer = http.createServer((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('hello-from-unknown');
      });
      const httpPort = await new Promise<number>((resolve) => {
        httpServer.listen(0, '127.0.0.1', () => {
          resolve((httpServer.address() as import('node:net').AddressInfo).port);
        });
      });

      try {
        process.env[ENV_KEY] = '1';
        proxy = createMitmProxy({
          socketPath,
          ca,
          providers: [{ config: testProvider, fakeKey, realKey }],
          dnsLookup: localhostDnsLookup,
          allowPrivateDestinationsForTests: true,
        });
        await proxy.start();

        const { statusCode, body } = await new Promise<{ statusCode: number; body: string }>((resolve, reject) => {
          const req = http.request(
            {
              socketPath,
              method: 'GET',
              path: `http://unknown.example.com:${httpPort}/`,
              headers: { host: `unknown.example.com:${httpPort}` },
            },
            (res) => {
              let data = '';
              res.on('data', (chunk: Buffer) => (data += chunk.toString()));
              res.on('end', () => resolve({ statusCode: res.statusCode ?? 0, body: data }));
            },
          );
          req.on('error', reject);
          req.end();
        });

        expect(statusCode).toBe(200);
        expect(body).toBe('hello-from-unknown');
      } finally {
        httpServer.close();
      }
    });

    it('returns 403 for plain HTTP proxy requests to provider hosts even when set', async () => {
      process.env[ENV_KEY] = '1';
      proxy = createMitmProxy({
        socketPath,
        ca,
        providers: [{ config: testProvider, fakeKey, realKey }],
        dnsLookup: localhostDnsLookup,
        allowPrivateDestinationsForTests: true,
      });
      await proxy.start();

      // Plain HTTP to a known provider host must NOT be widened by the
      // wildcard — providers only accept their MITM/HTTPS path.
      const { statusCode, body } = await sendPlainHttpRequest(socketPath, 'http://api.test.com/v1/messages');
      expect(statusCode).toBe(403);
      expect(body).toBe('Forbidden: The IronCurtain proxy requires HTTPS for api.test.com.\n');
    });

    it('allows ws:// upgrade to an unknown host when set', async () => {
      const { server: wsServer, port: wsPort } = await createWsEchoServer();
      try {
        process.env[ENV_KEY] = '1';
        proxy = createMitmProxy({
          socketPath,
          ca,
          providers: [{ config: testProvider, fakeKey, realKey }],
          dnsLookup: localhostDnsLookup,
          allowPrivateDestinationsForTests: true,
        });
        await proxy.start();

        const { socket, headers } = await sendWsUpgrade(socketPath, 'ws-unknown.example.com', wsPort, '/echo');
        expect(headers['upgrade'].toLowerCase()).toBe('websocket');
        expect(headers['sec-websocket-accept']).toBeDefined();
        socket.destroy();
      } finally {
        wsServer.close();
      }
    });

    it('rejects ws:// upgrade to a provider host even when set', async () => {
      process.env[ENV_KEY] = '1';
      proxy = createMitmProxy({
        socketPath,
        ca,
        providers: [{ config: testProvider, fakeKey, realKey }],
        dnsLookup: localhostDnsLookup,
        allowPrivateDestinationsForTests: true,
      });
      await proxy.start();

      // The proxy writes a raw 403 line and closes the socket, so the HTTP
      // client may surface this as either a response or an error/close.
      const rejected = await new Promise<boolean>((resolve) => {
        const wsKey = crypto.randomBytes(16).toString('base64');
        const req = http.request({
          socketPath,
          method: 'GET',
          path: 'http://api.test.com/ws',
          headers: {
            host: 'api.test.com',
            upgrade: 'websocket',
            connection: 'Upgrade',
            'sec-websocket-key': wsKey,
            'sec-websocket-version': '13',
          },
        });
        req.on('upgrade', (_res, socket) => {
          socket.destroy();
          resolve(false);
        });
        req.on('response', (res) => {
          resolve(res.statusCode === 403);
          res.resume();
        });
        req.on('error', () => resolve(true));
        req.end();
      });
      expect(rejected).toBe(true);
    });
  });
});
