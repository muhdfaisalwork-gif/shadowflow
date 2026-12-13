// ============================================================================
// Shadow Flow Edge API & Automation Worker
// Powered by Cloudflare Workers, Cloudflare D1 (SQLite), and Workers AI
// ============================================================================

import {
  createKelviqClient,
  hasFeature,
  verifyKelviqWebhook,
  isValidKelviqPlanAndPeriod,
  resolveAppBaseUrl,
  toShadowFlowCustomerId,
  fromShadowFlowCustomerId,
  isShadowFlowWebhookEvent,
  SHADOWFLOW_APP_ID,
  WebhookVerificationError,
  KelviqApiError,
  type ChargePeriod,
  type FeatureListItem,
} from './kelviq';

export interface D1Result<T = unknown> {
  results?: T[];
  success: boolean;
  error?: string;
  meta?: Record<string, unknown>;
}

export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = unknown>(colName?: string): Promise<T | null>;
  run<T = unknown>(): Promise<D1Result<T>>;
  all<T = unknown>(): Promise<D1Result<T>>;
}

export interface D1Database {
  prepare(query: string): D1PreparedStatement;
  dump(): Promise<ArrayBuffer>;
  batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]>;
  exec(query: string): Promise<D1Result>;
}

export interface Env {
  ENVIRONMENT: string;
  APP_NAME: string;
  PAGES_ORIGIN?: string;
  JWT_SECRET?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  GROQ_API_KEY?: string;
  RESEND_API_KEY?: string;
  ADMIN_EMAILS?: string;
  ANALYTICS_SALT?: string;
  GITHUB_TOKEN?: string;
  GITHUB_REPO?: string;
  SEO_BOT_SECRET?: string;
  PAYMENTS_WEBHOOK_SECRET?: string;
  PAYMENTS_PROVIDER?: string;
  KELVIQ_SERVER_API_KEY?: string;
  KELVIQ_WEBHOOK_SECRET?: string;
  KELVIQ_ENV?: string;
  APP_BASE_URL?: string;
  DB: D1Database;
  AI?: {
    run: (model: string, input: Record<string, unknown>) => Promise<unknown>;
  };
}

interface UserPayload {
  id: string;
  email: string;
  display_name?: string;
  type?: string;
}

const ALLOWED_ORIGINS = [
  'https://shadowflow.work',
  'https://www.shadowflow.work',
  'https://shadowflow-kdy.pages.dev',
  'http://localhost:8080',
  'http://localhost:5173',
  'http://localhost:4173',
  'http://localhost:4180',
];

function getCorsHeaders(request: Request): HeadersInit {
  const origin = request.headers.get('Origin') || '';
  const isAllowed =
    ALLOWED_ORIGINS.includes(origin) ||
    /^https:\/\/[a-z0-9-]+\.shadowflow-kdy\.pages\.dev$/i.test(origin) ||
    /^http:\/\/localhost:[0-9]+$/i.test(origin) ||
    /^http:\/\/127\.0\.0\.1:[0-9]+$/i.test(origin);

  const allowOrigin = isAllowed ? origin : ALLOWED_ORIGINS[0];

  return {
    'Access-Control-Allow-Origin': allowOrigin,
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Requested-With, X-ShadowFlow-Signature, X-ShadowFlow-Timestamp',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  };
}

function jsonResponse(
  data: unknown,
  status = 200,
  request?: Request,
  extraHeaders?: Record<string, string>
): Response {
  const cors = request ? getCorsHeaders(request) : { 'Access-Control-Allow-Origin': '*' };
  let isSensitiveRoute = false;
  if (request) {
    try {
      const p = new URL(request.url).pathname;
      isSensitiveRoute = p.startsWith('/api/auth/') || p.startsWith('/api/admin/') || p.startsWith('/api/kelviq/');
    } catch {
      isSensitiveRoute = false;
    }
  }
  const body = request?.method === 'HEAD' ? null : JSON.stringify(data, null, 2);
  return new Response(body, {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Strict-Transport-Security': 'max-age=31536000; includeSubDomains; preload',
      'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'X-Robots-Tag': 'noindex, nofollow',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
      ...(isSensitiveRoute ? { 'Cache-Control': 'no-store, private' } : {}),
      ...cors,
      ...(extraHeaders || {}),
    },
  });
}

function safeJsonParse<T>(value: unknown, fallback: T): T {
  if (typeof value !== 'string') {
    return (value ?? fallback) as T;
  }
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

async function readBoundedText(request: Request, maxBytes: number): Promise<{ text: string; tooLarge: boolean }> {
  const declaredLen = parseInt(request.headers.get('content-length') || '0', 10);
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    return { text: '', tooLarge: true };
  }
  if (!request.body) {
    return { text: '', tooLarge: false };
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          return { text: '', tooLarge: true };
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { text: new TextDecoder().decode(combined), tooLarge: false };
}

async function readBoundedJson<T = Record<string, unknown>>(
  request: Request,
  maxBytes: number,
  options: { allowEmpty?: boolean; requireObject?: boolean } = {}
): Promise<{ ok: true; data: T } | { ok: false; status: 400 | 413; error: string }> {
  const { text, tooLarge } = await readBoundedText(request, maxBytes);
  if (tooLarge) {
    return { ok: false, status: 413, error: `Payload Too Large: maximum body size is ${Math.round(maxBytes / 1024)}KB` };
  }
  if (text.trim().length === 0) {
    if (options.allowEmpty) {
      return { ok: true, data: {} as T };
    }
    return { ok: false, status: 400, error: 'Request body must be valid JSON' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, status: 400, error: 'Invalid JSON request body' };
  }
  if (options.requireObject !== false && (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))) {
    return { ok: false, status: 400, error: 'Request body must be a JSON object' };
  }
  return { ok: true, data: parsed as T };
}

function validateWorkflowPayload(
  body: Record<string, unknown>,
  allowChangeSummary = false
): string | null {
  if (body.name !== undefined && typeof body.name !== 'string') {
    return 'name must be a string';
  }
  if (body.description !== undefined && typeof body.description !== 'string') {
    return 'description must be a string';
  }
  if (body.nodes !== undefined && !Array.isArray(body.nodes)) {
    return 'nodes must be an array';
  }
  if (body.edges !== undefined && !Array.isArray(body.edges)) {
    return 'edges must be an array';
  }
  if (body.settings !== undefined && (typeof body.settings !== 'object' || body.settings === null || Array.isArray(body.settings))) {
    return 'settings must be a JSON object';
  }
  if (allowChangeSummary && body.change_summary !== undefined && typeof body.change_summary !== 'string') {
    return 'change_summary must be a string';
  }
  return null;
}

function formatWorkflowRunRow(r: Record<string, unknown>) {
  return {
    id: String(r.id),
    workflow_id: String(r.workflow_id),
    status: String(r.status),
    started_at: String(r.started_at),
    finished_at: r.finished_at ? String(r.finished_at) : null,
    error_log: r.error_log ? String(r.error_log) : null,
    logs: safeJsonParse(r.logs, []),
  };
}

interface DagNodeInput {
  id: string;
  type?: string;
  label?: string;
  config?: Record<string, unknown>;
  parameters?: Record<string, unknown>;
  data?: {
    label?: string;
    type?: string;
    flowType?: string;
    config?: Record<string, unknown>;
  };
}

interface DagEdgeInput {
  id?: string;
  source: string;
  target: string;
  sourceHandle?: string | null;
  targetHandle?: string | null;
}

interface DagStepTrace {
  nodeId: string;
  label: string;
  type: string;
  status: 'completed' | 'skipped';
  durationMs: number;
  output: unknown;
  payloadBytes?: number;
}

type DagExecResult =
  | {
      ok: true;
      executionOrder: string[];
      stepsExecuted: number;
      stepTraces: DagStepTrace[];
      output: unknown;
      totalDurationMs: number;
      metrics?: {
        totalSteps: number;
        completedSteps: number;
        skippedSteps: number;
        totalDurationMs: number;
      };
    }
  | {
      ok: false;
      status: number;
      error: string;
      cycleNodes?: string[];
    };

const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function getByDotPath(obj: unknown, path: string): unknown {
  if (!path || obj === null || typeof obj !== 'object') return undefined;
  const parts = path.split('.').filter(Boolean);
  let cur: unknown = obj;
  for (const part of parts) {
    if (UNSAFE_OBJECT_KEYS.has(part)) return undefined;
    if (cur === null || typeof cur !== 'object') return undefined;
    if (!Object.prototype.hasOwnProperty.call(cur, part)) return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

function interpolateTemplate(template: string, inputObj: unknown): string {
  return template.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_match, key: string) => {
    const val = getByDotPath(inputObj, key);
    return val === undefined || val === null ? '' : String(val);
  });
}

function evaluateCondition(
  actual: unknown,
  operator: string,
  expected: unknown
): boolean {
  const op = operator.toLowerCase();
  if (op === 'exists') {
    return actual !== undefined && actual !== null && actual !== '';
  }
  if (op === 'not_exists') {
    return actual === undefined || actual === null || actual === '';
  }
  if (op === 'eq' || op === '==' || op === '===') {
    return actual === expected || String(actual) === String(expected);
  }
  if (op === 'neq' || op === '!=' || op === '!==') {
    return actual !== expected && String(actual) !== String(expected);
  }
  const numActual = Number(actual);
  const numExpected = Number(expected);
  const bothNumeric = Number.isFinite(numActual) && Number.isFinite(numExpected) && actual !== '' && actual !== null && actual !== undefined;
  if (op === 'gt' || op === '>') return bothNumeric && numActual > numExpected;
  if (op === 'gte' || op === '>=') return bothNumeric && numActual >= numExpected;
  if (op === 'lt' || op === '<') return bothNumeric && numActual < numExpected;
  if (op === 'lte' || op === '<=') return bothNumeric && numActual <= numExpected;
  if (op === 'contains') {
    if (typeof actual === 'string') return actual.includes(String(expected ?? ''));
    if (Array.isArray(actual)) return actual.includes(expected);
    return false;
  }
  if (op === 'not_contains') {
    if (typeof actual === 'string') return !actual.includes(String(expected ?? ''));
    if (Array.isArray(actual)) return !actual.includes(expected);
    return true;
  }
  if (op === 'starts_with') {
    return typeof actual === 'string' && actual.startsWith(String(expected ?? ''));
  }
  if (op === 'ends_with') {
    return typeof actual === 'string' && actual.endsWith(String(expected ?? ''));
  }
  if (op === 'in') {
    const items = Array.isArray(expected)
      ? expected
      : typeof expected === 'string'
        ? expected.split(',').map((s) => s.trim())
        : [];
    return items.some(
      (item) => item === actual || (actual !== undefined && actual !== null && String(item) === String(actual))
    );
  }
  return Boolean(actual);
}

function isForbiddenIpv4Octets(o0: number, o1: number, o2: number, o3: number): string | null {
  if (o0 > 255 || o1 > 255 || o2 > 255 || o3 > 255 || o0 < 0 || o1 < 0 || o2 < 0 || o3 < 0) {
    return 'Invalid IPv4 octet value';
  }
  if (o0 === 0) return 'Target 0.0.0.0/8 is forbidden';
  if (o0 === 127) return 'Loopback 127.0.0.0/8 is forbidden';
  if (o0 === 10) return 'Private address 10.0.0.0/8 is forbidden';
  if (o0 === 172 && o1 >= 16 && o1 <= 31) return 'Private address 172.16.0.0/12 is forbidden';
  if (o0 === 192 && o1 === 168) return 'Private address 192.168.0.0/16 is forbidden';
  if (o0 === 169 && o1 === 254) return 'Cloud metadata 169.254.0.0/16 is forbidden';
  if (o0 === 100 && o1 >= 64 && o1 <= 127) return 'Shared address space 100.64.0.0/10 is forbidden';
  if (o0 >= 224) return 'Multicast and reserved addresses are forbidden';
  return null;
}

function isSsrfSafeUrl(rawUrl: string): { safe: boolean; error?: string; url?: URL } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { safe: false, error: 'Invalid URL format' };
  }

  const protocol = parsed.protocol.toLowerCase();
  if (protocol !== 'http:' && protocol !== 'https:') {
    return { safe: false, error: `Protocol "${protocol}" not allowed (only HTTP and HTTPS supported)` };
  }

  const hostname = parsed.hostname.toLowerCase().trim();
  if (!hostname) {
    return { safe: false, error: 'Hostname cannot be empty' };
  }

  if (parsed.username || parsed.password) {
    return { safe: false, error: 'Embedded credentials in URL are forbidden' };
  }

  if (
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname === '[::1]' ||
    hostname === '::1' ||
    hostname === 'metadata.google.internal' ||
    hostname === 'instance-data' ||
    hostname.endsWith('.internal') ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.localdomain') ||
    hostname.endsWith('.corp') ||
    hostname.endsWith('.lan') ||
    hostname.endsWith('.home')
  ) {
    return { safe: false, error: 'Local and internal hostnames are forbidden' };
  }

  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
  if (ipv4Match) {
    const o0 = parseInt(ipv4Match[1], 10);
    const o1 = parseInt(ipv4Match[2], 10);
    const o2 = parseInt(ipv4Match[3], 10);
    const o3 = parseInt(ipv4Match[4], 10);
    const err = isForbiddenIpv4Octets(o0, o1, o2, o3);
    if (err) return { safe: false, error: err };
  }

  if (hostname.startsWith('[') && hostname.endsWith(']')) {
    const raw6 = hostname.slice(1, -1).toLowerCase();
    if (
      raw6 === '::1' ||
      raw6 === '::' ||
      /^fe[89ab][0-9a-f]?:/.test(raw6) ||
      raw6.startsWith('fc') ||
      raw6.startsWith('fd') ||
      raw6.startsWith('64:ff9b:') ||
      raw6.startsWith('100::')
    ) {
      return { safe: false, error: 'Private and loopback IPv6 targets are forbidden' };
    }

    // Check IPv4-mapped IPv6 addresses in both dotted (::ffff:127.0.0.1) and V8 normalized hex (::ffff:7f00:1) forms
    const mappedDotted = /^::ffff:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(raw6);
    if (mappedDotted) {
      const err = isForbiddenIpv4Octets(
        parseInt(mappedDotted[1], 10),
        parseInt(mappedDotted[2], 10),
        parseInt(mappedDotted[3], 10),
        parseInt(mappedDotted[4], 10)
      );
      if (err) return { safe: false, error: `IPv6-mapped ${err}` };
    }

    const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(raw6);
    if (mappedHex) {
      const hi = parseInt(mappedHex[1], 16);
      const lo = parseInt(mappedHex[2], 16);
      const err = isForbiddenIpv4Octets((hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff);
      if (err) return { safe: false, error: `IPv6-mapped ${err}` };
    }
  }

  return { safe: true, url: parsed };
}

interface WorkflowValidationReport {
  valid: boolean;
  hasCycles: boolean;
  cycleNodes: string[];
  orphanNodes: string[];
  danglingEdges: Array<{ source: string; target: string; reason: string }>;
  errors: string[];
  warnings: string[];
  stats: {
    nodeCount: number;
    edgeCount: number;
    rootNodeIds: string[];
    terminalNodeIds: string[];
    nodeTypes: Record<string, number>;
  };
}

function analyzeWorkflowGraph(
  nodes: DagNodeInput[],
  edges: DagEdgeInput[]
): WorkflowValidationReport {
  const errors: string[] = [];
  const warnings: string[] = [];
  const nodeMap = new Map<string, DagNodeInput>();
  const nodeTypes: Record<string, number> = {};

  if (!Array.isArray(nodes)) {
    return {
      valid: false,
      hasCycles: false,
      cycleNodes: [],
      orphanNodes: [],
      danglingEdges: [],
      errors: ['nodes must be an array'],
      warnings: [],
      stats: { nodeCount: 0, edgeCount: 0, rootNodeIds: [], terminalNodeIds: [], nodeTypes: {} },
    };
  }

  if (nodes.length > 100) {
    errors.push('Exceeds maximum limit of 100 nodes per workflow');
  }

  for (const node of nodes) {
    if (!node || typeof node !== 'object') {
      errors.push('Encountered non-object entry in nodes array');
      continue;
    }
    const id = typeof node.id === 'string' ? node.id.trim() : '';
    if (!id) {
      errors.push('Each node must have a non-empty string id');
      continue;
    }
    if (nodeMap.has(id)) {
      errors.push(`Duplicate node id: "${id}"`);
    } else {
      nodeMap.set(id, node);
    }

    const type = String(node.data?.flowType || node.data?.type || node.type || 'action').toLowerCase();
    nodeTypes[type] = (nodeTypes[type] || 0) + 1;

    const cfg = (node.data?.config || node.config || node.parameters || {}) as Record<string, unknown>;

    if (type === 'http-request' || type === 'http' || type === 'webhook-callout' || type === 'api-call') {
      if (!cfg.url || typeof cfg.url !== 'string') {
        errors.push(`Node "${id}" (${type}) requires a non-empty string "url" configuration`);
      } else if (!cfg.url.includes('{{')) {
        const ssrf = isSsrfSafeUrl(cfg.url);
        if (!ssrf.safe) {
          errors.push(`Node "${id}" (${type}) URL is rejected by SSRF guard: ${ssrf.error}`);
        }
      }
    } else if (type === 'condition' || type === 'if-else' || type === 'filter') {
      if (!cfg.operator && !cfg.field) {
        warnings.push(`Node "${id}" (${type}) has neither "field" nor "operator" configured; defaults to truthy check`);
      }
    } else if (type === 'switch' || type === 'router') {
      if (!cfg.cases || typeof cfg.cases !== 'object') {
        warnings.push(`Node "${id}" (${type}) has no "cases" definition configured`);
      }
    } else if (type === 'pick' || type === 'select') {
      if (!Array.isArray(cfg.keys) || cfg.keys.length === 0) {
        warnings.push(`Node "${id}" (${type}) has no "keys" array configured to select`);
      }
    }
  }

  const danglingEdges: Array<{ source: string; target: string; reason: string }> = [];
  const inDegree = new Map<string, number>();
  const outDegree = new Map<string, number>();
  const outgoing = new Map<string, DagEdgeInput[]>();

  for (const id of nodeMap.keys()) {
    inDegree.set(id, 0);
    outDegree.set(id, 0);
    outgoing.set(id, []);
  }

  const safeEdges = Array.isArray(edges) ? edges : [];
  if (safeEdges.length > 500) {
    errors.push('Exceeds maximum limit of 500 edges per workflow');
  }

  for (const edge of safeEdges) {
    if (!edge || typeof edge !== 'object') continue;
    const src = typeof edge.source === 'string' ? edge.source.trim() : '';
    const tgt = typeof edge.target === 'string' ? edge.target.trim() : '';

    if (!src || !tgt) {
      danglingEdges.push({ source: src, target: tgt, reason: 'Edge is missing source or target id' });
      errors.push(`Malformed edge: missing source or target`);
      continue;
    }

    if (!nodeMap.has(src)) {
      danglingEdges.push({ source: src, target: tgt, reason: `Source node "${src}" does not exist` });
      errors.push(`Dangling edge: source node "${src}" does not exist`);
      continue;
    }
    if (!nodeMap.has(tgt)) {
      danglingEdges.push({ source: src, target: tgt, reason: `Target node "${tgt}" does not exist` });
      errors.push(`Dangling edge: target node "${tgt}" does not exist`);
      continue;
    }

    outgoing.get(src)!.push(edge);
    inDegree.set(tgt, (inDegree.get(tgt) ?? 0) + 1);
    outDegree.set(src, (outDegree.get(src) ?? 0) + 1);
  }

  const queue: string[] = [];
  const rootNodeIds: string[] = [];
  const terminalNodeIds: string[] = [];
  const orphanNodes: string[] = [];

  for (const [id, deg] of inDegree.entries()) {
    if (deg === 0) {
      queue.push(id);
      rootNodeIds.push(id);
    }
    const outDeg = outDegree.get(id) ?? 0;
    if (outDeg === 0) {
      terminalNodeIds.push(id);
    }
    if (deg === 0 && outDeg === 0 && nodeMap.size > 1) {
      orphanNodes.push(id);
      warnings.push(`Node "${id}" is disconnected from the workflow graph (orphan node)`);
    }
  }

  const sortedOrder: string[] = [];
  const tempInDegree = new Map(inDegree);
  while (queue.length > 0) {
    const current = queue.shift()!;
    sortedOrder.push(current);
    for (const edge of outgoing.get(current) || []) {
      const nextDeg = (tempInDegree.get(edge.target) ?? 0) - 1;
      tempInDegree.set(edge.target, nextDeg);
      if (nextDeg === 0) {
        queue.push(edge.target);
      }
    }
  }

  let hasCycles = false;
  let cycleNodes: string[] = [];
  if (sortedOrder.length !== nodeMap.size) {
    hasCycles = true;
    const visited = new Set(sortedOrder);
    cycleNodes = Array.from(nodeMap.keys()).filter((id) => !visited.has(id));
    errors.push(`Workflow graph contains a cycle involving nodes: ${cycleNodes.join(', ')}`);
  }

  return {
    valid: errors.length === 0,
    hasCycles,
    cycleNodes,
    orphanNodes,
    danglingEdges,
    errors,
    warnings,
    stats: {
      nodeCount: nodeMap.size,
      edgeCount: safeEdges.length,
      rootNodeIds,
      terminalNodeIds,
      nodeTypes,
    },
  };
}

async function executeDagGraph(
  nodes: DagNodeInput[],
  edges: DagEdgeInput[],
  initialInput: unknown,
  options: { maxDurationMs?: number } = {}
): Promise<DagExecResult> {
  if (nodes.length > 100) {
    return { ok: false, status: 400, error: 'DAG limit exceeded: maximum 100 nodes allowed per execution' };
  }
  if (edges.length > 500) {
    return { ok: false, status: 400, error: 'DAG limit exceeded: maximum 500 edges allowed per execution' };
  }

  const nodeMap = new Map<string, DagNodeInput>();
  for (const node of nodes) {
    const id = node && typeof node.id === 'string' ? node.id.trim() : '';
    if (!id) {
      return { ok: false, status: 400, error: 'Each DAG node requires a non-empty string id' };
    }
    if (nodeMap.has(id)) {
      return { ok: false, status: 400, error: `Duplicate DAG node id: ${id}` };
    }
    nodeMap.set(id, node);
  }

  const inDegree = new Map<string, number>();
  const outgoing = new Map<string, DagEdgeInput[]>();
  for (const id of nodeMap.keys()) {
    inDegree.set(id, 0);
    outgoing.set(id, []);
  }

  for (const edge of edges) {
    if (!edge || typeof edge.source !== 'string' || typeof edge.target !== 'string') continue;
    const src = edge.source.trim();
    const tgt = edge.target.trim();
    if (!nodeMap.has(src) || !nodeMap.has(tgt)) continue;
    outgoing.get(src)!.push(edge);
    inDegree.set(tgt, (inDegree.get(tgt) ?? 0) + 1);
  }

  const hasIncoming = new Map<string, boolean>();
  const queue: string[] = [];
  for (const [id, deg] of inDegree.entries()) {
    hasIncoming.set(id, deg > 0);
    if (deg === 0) queue.push(id);
  }

  const executionOrder: string[] = [];
  const tempInDegree = new Map(inDegree);
  while (queue.length > 0) {
    const current = queue.shift()!;
    executionOrder.push(current);
    for (const edge of outgoing.get(current) || []) {
      const nextDeg = (tempInDegree.get(edge.target) ?? 0) - 1;
      tempInDegree.set(edge.target, nextDeg);
      if (nextDeg === 0) {
        queue.push(edge.target);
      }
    }
  }

  if (executionOrder.length !== nodeMap.size) {
    const visited = new Set(executionOrder);
    const cycleNodes = Array.from(nodeMap.keys()).filter((id) => !visited.has(id));
    return {
      ok: false,
      status: 400,
      error: 'Workflow graph contains a cycle',
      cycleNodes,
    };
  }

  const startTime = Date.now();
  const maxDurationMs =
    typeof options.maxDurationMs === 'number' && Number.isFinite(options.maxDurationMs)
      ? Math.min(Math.max(options.maxDurationMs, 500), 45000)
      : 25000;
  const activatedInputs = new Map<string, unknown[]>();
  const stepTraces: DagStepTrace[] = [];
  let stepsExecuted = 0;
  let lastCompletedOutput: unknown = initialInput;

  for (const nodeId of executionOrder) {
    if (Date.now() - startTime > maxDurationMs) {
      return {
        ok: false,
        status: 408,
        error: `DAG execution timed out after ${Date.now() - startTime}ms (limit: ${maxDurationMs}ms)`,
      };
    }
    const node = nodeMap.get(nodeId)!;
    const nodeType = String(node.data?.flowType || node.data?.type || node.type || 'action').toLowerCase();
    const label = String(node.data?.label || node.label || nodeId);
    const cfg = (node.data?.config || node.config || node.parameters || {}) as Record<string, unknown>;

    const parentOutputs = activatedInputs.get(nodeId) || [];
    const isRoot = !hasIncoming.get(nodeId);
    if (!isRoot && parentOutputs.length === 0) {
      stepTraces.push({
        nodeId,
        label,
        type: nodeType,
        status: 'skipped',
        durationMs: 0,
        output: null,
        payloadBytes: 0,
      });
      continue;
    }

    const stepStart = Date.now();
    const currentInput = isRoot
      ? initialInput
      : nodeType === 'merge' || parentOutputs.length > 1
        ? { merged: parentOutputs }
        : parentOutputs[0];

    let output: unknown;
    let routeBranch: 'true' | 'false' | null = null;
    let routeHandles: Set<string> | null = null;

    if (nodeType === 'trigger' || nodeType === 'webhook' || nodeType === 'manual' || nodeType === 'schedule') {
      output = currentInput;
    } else if (nodeType === 'transform' || nodeType === 'set' || nodeType === 'template' || nodeType === 'format') {
      const mapping = (cfg.fields && typeof cfg.fields === 'object'
        ? cfg.fields
        : cfg.mapping && typeof cfg.mapping === 'object'
          ? cfg.mapping
          : null) as Record<string, unknown> | null;
      if (mapping) {
        const base =
          currentInput && typeof currentInput === 'object' && !Array.isArray(currentInput)
            ? { ...(currentInput as Record<string, unknown>) }
            : {};
        for (const [k, v] of Object.entries(mapping)) {
          if (UNSAFE_OBJECT_KEYS.has(k)) continue;
          base[k] = typeof v === 'string' ? interpolateTemplate(v, currentInput) : v;
        }
        output = base;
      } else if (typeof cfg.template === 'string') {
        output = {
          rendered: interpolateTemplate(cfg.template, currentInput),
          data: currentInput,
        };
      } else if (currentInput && typeof currentInput === 'object' && !Array.isArray(currentInput)) {
        output = { ...(currentInput as Record<string, unknown>), transformed: true };
      } else {
        output = { value: currentInput, transformed: true };
      }
    } else if (nodeType === 'condition' || nodeType === 'if-else' || nodeType === 'filter') {
      const field = String(cfg.field || '');
      const operator = String(cfg.operator || 'exists');
      const expected = cfg.value;
      const actual = field ? getByDotPath(currentInput, field) : currentInput;
      const matched = evaluateCondition(actual, operator, expected);
      routeBranch = matched ? 'true' : 'false';
      output = { matched, branch: routeBranch, field, actual, data: currentInput };
    } else if (nodeType === 'switch' || nodeType === 'router') {
      const field = String(cfg.field || '');
      const actual = field ? getByDotPath(currentInput, field) : currentInput;
      let matchedCase = 'default';
      routeHandles = new Set(['default', 'fallback', 'output_default']);

      if (Array.isArray(cfg.cases)) {
        for (let idx = 0; idx < cfg.cases.length; idx++) {
          const c = cfg.cases[idx];
          if (!c || typeof c !== 'object' || Array.isArray(c)) continue;
          const item = c as { value?: unknown; handle?: unknown; operator?: unknown };
          const op = typeof item.operator === 'string' ? item.operator : 'eq';
          if (evaluateCondition(actual, op, item.value)) {
            const explicitHandle = typeof item.handle === 'string' ? item.handle.trim().toLowerCase() : '';
            matchedCase = explicitHandle || `case_${idx}`;
            routeHandles = explicitHandle
              ? new Set([explicitHandle])
              : new Set([`case_${idx}`, `output_${idx}`]);
            break;
          }
        }
      } else if (cfg.cases && typeof cfg.cases === 'object') {
        for (const [key, val] of Object.entries(cfg.cases as Record<string, unknown>)) {
          if (UNSAFE_OBJECT_KEYS.has(key)) continue;
          if (evaluateCondition(actual, 'eq', val)) {
            matchedCase = key.toLowerCase();
            routeHandles = new Set([matchedCase]);
            break;
          }
        }
      }

      output = { field, actual, matchedCase, data: currentInput };
    } else if (nodeType === 'pick' || nodeType === 'select') {
      const keys = Array.isArray(cfg.keys) ? cfg.keys : [];
      const picked: Record<string, unknown> = {};
      for (const rawKey of keys) {
        if (typeof rawKey !== 'string') continue;
        const path = rawKey.trim();
        if (!path) continue;
        const segments = path.split('.').filter(Boolean);
        const leafKey = segments[segments.length - 1];
        if (!leafKey || UNSAFE_OBJECT_KEYS.has(leafKey)) continue;
        const val = getByDotPath(currentInput, path);
        if (val !== undefined) {
          picked[leafKey] = val;
        }
      }
      output = picked;
    } else if (nodeType === 'json-parse' || nodeType === 'parse-json') {
      const field = typeof cfg.field === 'string' ? cfg.field.trim() : '';
      const rawVal = field ? getByDotPath(currentInput, field) : currentInput;
      const parsed = typeof rawVal === 'string' ? safeJsonParse<unknown>(rawVal, null) : (rawVal ?? null);
      if (field) {
        const rawOut = typeof cfg.outputField === 'string' ? cfg.outputField.trim() : '';
        const outKey =
          rawOut && !UNSAFE_OBJECT_KEYS.has(rawOut)
            ? rawOut
            : !field.includes('.') && !UNSAFE_OBJECT_KEYS.has(field)
              ? field
              : 'parsed';
        const base =
          currentInput && typeof currentInput === 'object' && !Array.isArray(currentInput)
            ? { ...(currentInput as Record<string, unknown>) }
            : {};
        base[outKey] = parsed;
        output = base;
      } else {
        output = parsed;
      }
    } else if (nodeType === 'merge') {
      output = { merged: parentOutputs };
    } else if (
      nodeType === 'http-request' ||
      nodeType === 'http' ||
      nodeType === 'webhook-callout' ||
      nodeType === 'api-call' ||
      nodeType === 'fetch'
    ) {
      const rawUrl = typeof cfg.url === 'string' ? interpolateTemplate(cfg.url, currentInput).trim() : '';
      if (!rawUrl) {
        output = { ok: false, error: 'HTTP Request node requires a non-empty "url" config string', status: 400 };
      } else {
        const ssrfCheck = isSsrfSafeUrl(rawUrl);
        if (!ssrfCheck.safe || !ssrfCheck.url) {
          output = {
            ok: false,
            error: `SSRF_BLOCKED: ${ssrfCheck.error || 'Target URL is not permitted'}`,
            url: rawUrl,
            blocked: true,
            status: 403,
          };
        } else {
          const rawMethod = typeof cfg.method === 'string' ? cfg.method.trim().toUpperCase() : 'GET';
          const validMethods = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']);
          const method = validMethods.has(rawMethod) ? rawMethod : 'GET';
          const timeoutMs =
            typeof cfg.timeoutMs === 'number' && Number.isFinite(cfg.timeoutMs)
              ? Math.min(Math.max(cfg.timeoutMs, 500), 15000)
              : 8000;

          const reqHeaders: Record<string, string> = {
            'User-Agent': 'ShadowFlow-Automations/1.0',
            'Accept': 'application/json, text/plain, */*',
          };

          if (cfg.headers && typeof cfg.headers === 'object' && !Array.isArray(cfg.headers)) {
            for (const [hk, hv] of Object.entries(cfg.headers as Record<string, unknown>)) {
              if (UNSAFE_OBJECT_KEYS.has(hk)) continue;
              if (typeof hv === 'string') {
                reqHeaders[hk] = interpolateTemplate(hv, currentInput);
              } else if (hv !== null && hv !== undefined) {
                reqHeaders[hk] = String(hv);
              }
            }
          }

          let reqBody: string | undefined = undefined;
          if (method !== 'GET' && method !== 'HEAD') {
            if (typeof cfg.body === 'string') {
              reqBody = interpolateTemplate(cfg.body, currentInput);
            } else if (cfg.body !== undefined && cfg.body !== null) {
              reqBody = JSON.stringify(cfg.body);
              if (!Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'content-type')) {
                reqHeaders['Content-Type'] = 'application/json';
              }
            } else if (
              currentInput !== undefined &&
              currentInput !== null &&
              typeof currentInput === 'object' &&
              Object.keys(currentInput).length > 0
            ) {
              reqBody = JSON.stringify(currentInput);
              if (!Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'content-type')) {
                reqHeaders['Content-Type'] = 'application/json';
              }
            }
          }

          const retryCfg = (cfg.retry && typeof cfg.retry === 'object' ? cfg.retry : {}) as {
            maxAttempts?: unknown;
            backoffMs?: unknown;
          };
          const rawAttempts =
            typeof retryCfg.maxAttempts === 'number'
              ? retryCfg.maxAttempts
              : typeof cfg.retries === 'number'
                ? cfg.retries + 1
                : 1;
          const maxAttempts = Math.min(Math.max(Math.floor(rawAttempts), 1), 3);
          const backoffMs =
            typeof retryCfg.backoffMs === 'number' && Number.isFinite(retryCfg.backoffMs)
              ? Math.min(Math.max(retryCfg.backoffMs, 50), 2000)
              : 300;

          let attempt = 0;
          let lastFetchError = '';
          let fetchSuccess = false;

          while (attempt < maxAttempts && !fetchSuccess) {
            attempt++;
            try {
              const controller = new AbortController();
              const timer = setTimeout(() => controller.abort(), timeoutMs);
              const response = await fetch(ssrfCheck.url.toString(), {
                method,
                headers: reqHeaders,
                body: reqBody,
                redirect: 'error',
                signal: controller.signal,
              });
              clearTimeout(timer);

              if (!response.ok && response.status >= 500 && attempt < maxAttempts) {
                await new Promise((r) => setTimeout(r, backoffMs * attempt));
                continue;
              }

              let resText = '';
              if (response.body) {
                const reader = response.body.getReader();
                const chunks: Uint8Array[] = [];
                let bytesRead = 0;
                const maxResponseBytes = 512 * 1024;
                try {
                  while (true) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    if (value) {
                      bytesRead += value.byteLength;
                      if (bytesRead > maxResponseBytes) {
                        await reader.cancel().catch(() => {});
                        break;
                      }
                      chunks.push(value);
                    }
                  }
                } finally {
                  reader.releaseLock();
                }
                const merged = new Uint8Array(bytesRead);
                let offset = 0;
                for (const c of chunks) {
                  merged.set(c, offset);
                  offset += c.byteLength;
                }
                resText = new TextDecoder().decode(merged);
              }

              const contentType = response.headers.get('content-type') || '';
              const parsedData = contentType.includes('application/json')
                ? safeJsonParse<unknown>(resText, resText)
                : resText;

              output = {
                ok: response.ok,
                status: response.status,
                statusText: response.statusText,
                headers: Object.fromEntries(response.headers.entries()),
                data: parsedData,
                url: ssrfCheck.url.toString(),
                attempts: attempt,
              };
              fetchSuccess = true;
            } catch (fetchErr: unknown) {
              const message = fetchErr instanceof Error ? fetchErr.message : String(fetchErr);
              lastFetchError = message;
              if (attempt < maxAttempts) {
                await new Promise((r) => setTimeout(r, backoffMs * attempt));
              }
            }
          }

          if (!fetchSuccess) {
            output = {
              ok: false,
              error: `HTTP_REQUEST_FAILED: ${lastFetchError}`,
              url: ssrfCheck.url.toString(),
              status: 502,
              attempts: attempt,
            };
          }
        }
      }
    } else if (
      nodeType === 'crypto' ||
      nodeType === 'hash' ||
      nodeType === 'digest' ||
      nodeType === 'hmac' ||
      nodeType === 'uuid' ||
      nodeType === 'base64' ||
      nodeType === 'encode' ||
      nodeType === 'decode'
    ) {
      const rawOp =
        typeof cfg.operation === 'string'
          ? cfg.operation.trim().toLowerCase()
          : nodeType === 'uuid'
            ? 'uuid'
            : nodeType === 'hmac'
              ? 'hmac'
              : nodeType === 'base64'
                ? 'base64_encode'
                : 'sha256';

      const field = typeof cfg.field === 'string' ? cfg.field.trim() : '';
      const targetVal = field ? getByDotPath(currentInput, field) : currentInput;
      const encoding =
        typeof cfg.encoding === 'string' && cfg.encoding.trim().toLowerCase() === 'base64' ? 'base64' : 'hex';
      const outKey = typeof cfg.outputField === 'string' ? cfg.outputField.trim() : '';

      let computed: unknown;
      if (rawOp === 'uuid') {
        computed = crypto.randomUUID();
      } else if (rawOp === 'base64_encode' || rawOp === 'base64') {
        const textToEncode = typeof targetVal === 'string' ? targetVal : JSON.stringify(targetVal ?? '');
        const bytes = new TextEncoder().encode(textToEncode);
        let binary = '';
        for (let i = 0; i < bytes.length; i++) {
          binary += String.fromCharCode(bytes[i]);
        }
        computed = btoa(binary);
      } else if (rawOp === 'base64_decode') {
        try {
          const binary = atob(String(targetVal ?? ''));
          const bytes = new Uint8Array(binary.length);
          for (let i = 0; i < binary.length; i++) {
            bytes[i] = binary.charCodeAt(i);
          }
          const decodedText = new TextDecoder().decode(bytes);
          computed = safeJsonParse(decodedText, decodedText);
        } catch (decErr) {
          computed = { error: 'Failed to decode base64: ' + String(decErr) };
        }
      } else if (rawOp === 'hmac') {
        const secret =
          typeof cfg.secret === 'string'
            ? interpolateTemplate(cfg.secret, currentInput)
            : typeof cfg.key === 'string'
              ? interpolateTemplate(cfg.key, currentInput)
              : '';
        const textToSign = typeof targetVal === 'string' ? targetVal : JSON.stringify(targetVal ?? '');
        const enc = new TextEncoder();
        const key = await crypto.subtle.importKey(
          'raw',
          enc.encode(secret),
          { name: 'HMAC', hash: 'SHA-256' },
          false,
          ['sign']
        );
        const sig = await crypto.subtle.sign('HMAC', key, enc.encode(textToSign));
        computed =
          encoding === 'base64'
            ? btoa(String.fromCharCode(...new Uint8Array(sig)))
            : Array.from(new Uint8Array(sig))
                .map((b) => b.toString(16).padStart(2, '0'))
                .join('');
      } else {
        const algo = rawOp === 'sha512' ? 'SHA-512' : rawOp === 'sha1' ? 'SHA-1' : 'SHA-256';
        const textToHash = typeof targetVal === 'string' ? targetVal : JSON.stringify(targetVal ?? '');
        const hashBuf = await crypto.subtle.digest(algo, new TextEncoder().encode(textToHash));
        computed =
          encoding === 'base64'
            ? btoa(String.fromCharCode(...new Uint8Array(hashBuf)))
            : Array.from(new Uint8Array(hashBuf))
                .map((b) => b.toString(16).padStart(2, '0'))
                .join('');
      }

      if (outKey && !UNSAFE_OBJECT_KEYS.has(outKey)) {
        const base =
          currentInput && typeof currentInput === 'object' && !Array.isArray(currentInput)
            ? { ...(currentInput as Record<string, unknown>) }
            : {};
        base[outKey] = computed;
        output = base;
      } else {
        output = { operation: rawOp, result: computed, sourceField: field || null };
      }
    } else {
      output = { nodeType, label, status: 'executed', input: currentInput };
    }

    const durationMs = Date.now() - stepStart;
    const payloadBytes = output !== null && output !== undefined ? JSON.stringify(output).length : 0;
    stepsExecuted += 1;
    lastCompletedOutput = output;
    stepTraces.push({
      nodeId,
      label,
      type: nodeType,
      status: 'completed',
      durationMs,
      output,
      payloadBytes,
    });

    for (const edge of outgoing.get(nodeId) || []) {
      const handle = edge.sourceHandle ? String(edge.sourceHandle).toLowerCase() : '';
      let shouldActivate = true;
      if (routeHandles !== null) {
        shouldActivate = handle.length > 0 && routeHandles.has(handle);
      } else if (routeBranch === 'true') {
        shouldActivate = !handle || handle === 'output_0' || handle === 'true';
      } else if (routeBranch === 'false') {
        shouldActivate = handle === 'output_1' || handle === 'false';
      }
      if (shouldActivate) {
        const list = activatedInputs.get(edge.target) || [];
        list.push(output);
        activatedInputs.set(edge.target, list);
      }
    }
  }

  const completedSteps = stepTraces.filter((s) => s.status === 'completed').length;
  const skippedSteps = stepTraces.filter((s) => s.status === 'skipped').length;
  const totalDurationMs = Date.now() - startTime;

  return {
    ok: true,
    executionOrder,
    stepsExecuted,
    stepTraces,
    output: lastCompletedOutput,
    totalDurationMs,
    metrics: {
      totalSteps: stepTraces.length,
      completedSteps,
      skippedSteps,
      totalDurationMs,
    },
  };
}

const BACKEND_TOOLS_MANIFEST = {
  architecture: {
    frontend: 'gemma4:latest (Local Ollama — owns 100% of user input and output)',
    backend: 'shadowflow-worker (Cloudflare Workers + D1 — headless API and DAG execution)',
  },
  baseUrl: 'https://shadowflow.work',
  endpoints: {
    check_backend_health: { method: 'GET', path: '/api/health', requiresAuth: false },
    execute_dag: { method: 'POST', path: '/api/execute', requiresAuth: false },
    list_workflows: { method: 'GET', path: '/api/workflows', requiresAuth: true },
    create_workflow: { method: 'POST', path: '/api/workflows', requiresAuth: true },
    update_workflow: { method: 'PUT', path: '/api/workflows/:id', requiresAuth: true },
    delete_workflow: { method: 'DELETE', path: '/api/workflows/:id', requiresAuth: true },
    execute_saved_workflow: { method: 'POST', path: '/api/workflows/:id/execute', requiresAuth: true },
    get_workflow_runs: { method: 'GET', path: '/api/workflows/:id/runs', requiresAuth: true },
    get_workflow_run: { method: 'GET', path: '/api/workflows/:id/runs/:runId', requiresAuth: true },
    restore_workflow_version: { method: 'POST', path: '/api/workflows/:id/versions/:versionId/restore', requiresAuth: true },
    export_workflow: { method: 'GET', path: '/api/workflows/:id/export', requiresAuth: true },
    import_workflow: { method: 'POST', path: '/api/workflows/import', requiresAuth: true },
    duplicate_workflow: { method: 'POST', path: '/api/workflows/:id/duplicate', requiresAuth: true },
    validate_workflow: { method: 'POST', path: '/api/workflows/validate', requiresAuth: false },
    replay_workflow_run: { method: 'POST', path: '/api/workflows/:id/runs/:runId/replay', requiresAuth: true },
    cancel_workflow_run: { method: 'POST', path: '/api/workflows/:id/runs/:runId/cancel', requiresAuth: true },
    get_audit_logs: { method: 'GET', path: '/api/audit-logs', requiresAuth: true },
    prune_audit_logs: { method: 'DELETE', path: '/api/audit-logs', requiresAuth: true },
    get_workflow_audit_logs: { method: 'GET', path: '/api/workflows/:id/audit-logs', requiresAuth: true },
    trigger_webhook: { method: 'POST', path: '/webhook/:id', requiresAuth: false },
    get_admin_stats_summary: { method: 'GET', path: '/api/admin/stats/summary', requiresAuth: true },
    get_admin_stats_timeseries: { method: 'GET', path: '/api/admin/stats/timeseries', requiresAuth: true },
    get_admin_stats_repo: { method: 'GET', path: '/api/admin/stats/repo', requiresAuth: true },
    get_admin_stats_payments: { method: 'GET', path: '/api/admin/stats/payments', requiresAuth: true },
  },
  tools: [
    {
      type: 'function',
      function: {
        name: 'check_backend_health',
        description: 'Check ShadowFlow Cloudflare Worker and D1 database health and latency.',
        parameters: { type: 'object', properties: {}, required: [] },
      },
    },
    {
      type: 'function',
      function: {
        name: 'execute_dag',
        description: 'Execute a DAG workflow graph on the headless ShadowFlow backend using topological sorting and conditional routing.',
        parameters: {
          type: 'object',
          properties: {
            workflowId: { type: 'string', description: 'Optional workflow ID label.' },
            nodes: { type: 'array', description: 'Array of DAG nodes with id, type, label, and config.' },
            edges: { type: 'array', description: 'Array of DAG edges with source, target, and optional sourceHandle.' },
            input: { type: 'object', description: 'Initial JSON payload entering root nodes.' },
          },
          required: ['nodes'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'list_workflows',
        description: 'List workflows saved in D1 for the authenticated user.',
        parameters: { type: 'object', properties: {}, required: [] },
      },
    },
    {
      type: 'function',
      function: {
        name: 'create_workflow',
        description: 'Create and persist a workflow definition in D1.',
        parameters: {
          type: 'object',
          properties: {
            name: { type: 'string' },
            description: { type: 'string' },
            nodes: { type: 'array' },
            edges: { type: 'array' },
          },
          required: ['name', 'nodes', 'edges'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'execute_saved_workflow',
        description: 'Execute a saved workflow in D1 by ID and persist the run trace in workflow_runs.',
        parameters: {
          type: 'object',
          properties: {
            workflowId: { type: 'string' },
            input: { type: 'object' },
          },
          required: ['workflowId'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'get_workflow_runs',
        description: 'Retrieve recent execution run traces stored in D1 workflow_runs for a workflow.',
        parameters: {
          type: 'object',
          properties: {
            workflowId: { type: 'string' },
            limit: { type: 'number' },
          },
          required: ['workflowId'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'get_workflow_run',
        description: 'Retrieve a single workflow run trace by workflowId and runId from D1 workflow_runs.',
        parameters: {
          type: 'object',
          properties: {
            workflowId: { type: 'string' },
            runId: { type: 'string' },
          },
          required: ['workflowId', 'runId'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'restore_workflow_version',
        description: 'Restore a saved workflow to a prior snapshot from workflow_versions and record a new audit version.',
        parameters: {
          type: 'object',
          properties: {
            workflowId: { type: 'string' },
            versionId: { type: 'string' },
          },
          required: ['workflowId', 'versionId'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'update_workflow',
        description: 'Update an existing saved workflow definition or active state in D1 (supports partial updates).',
        parameters: {
          type: 'object',
          properties: {
            workflowId: { type: 'string' },
            name: { type: 'string' },
            description: { type: 'string' },
            nodes: { type: 'array' },
            edges: { type: 'array' },
            settings: { type: 'object' },
            is_active: { type: 'boolean' },
            change_summary: { type: 'string' },
          },
          required: ['workflowId'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'delete_workflow',
        description: 'Delete a saved workflow and its version/run history from D1.',
        parameters: {
          type: 'object',
          properties: {
            workflowId: { type: 'string' },
          },
          required: ['workflowId'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'export_workflow',
        description: 'Export a saved workflow from D1 as a portable JSON snapshot with metadata, nodes, edges, and settings.',
        parameters: {
          type: 'object',
          properties: {
            workflowId: { type: 'string', description: 'Unique workflow ID to export.' },
          },
          required: ['workflowId'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'import_workflow',
        description: 'Import a portable workflow JSON snapshot into D1, generating a new workflow ID and initial version record.',
        parameters: {
          type: 'object',
          properties: {
            workflow: {
              type: 'object',
              description: 'Workflow object containing name, nodes, edges, description, and settings.',
            },
          },
          required: ['workflow'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'duplicate_workflow',
        description: 'Duplicate / clone an existing saved workflow with an inactive initial state and a copy suffix.',
        parameters: {
          type: 'object',
          properties: {
            workflowId: { type: 'string', description: 'Source workflow ID to clone.' },
            name: { type: 'string', description: 'Optional custom name for the duplicated workflow.' },
          },
          required: ['workflowId'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'validate_workflow',
        description: 'Validate workflow graph topology and node configurations for cycles, orphan nodes, and SSRF before execution or persistence.',
        parameters: {
          type: 'object',
          properties: {
            nodes: { type: 'array', description: 'Array of DAG nodes with id, type, and config.' },
            edges: { type: 'array', description: 'Array of DAG edges with source and target.' },
          },
          required: ['nodes'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'replay_workflow_run',
        description: 'Replay / re-execute a previous workflow run from history with original or overridden input.',
        parameters: {
          type: 'object',
          properties: {
            workflowId: { type: 'string', description: 'Workflow ID.' },
            runId: { type: 'string', description: 'Previous run ID to replay.' },
            overrideInput: { type: 'object', description: 'Optional input payload overriding the original run input.' },
          },
          required: ['workflowId', 'runId'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'get_audit_logs',
        description: 'Query security and operational audit logs for the authenticated user, optionally filtered by action, resource_type, or resource_id.',
        parameters: {
          type: 'object',
          properties: {
            limit: { type: 'number', description: 'Maximum number of audit logs to return (1-200, default 50).' },
            resource_type: { type: 'string', description: 'Filter by resource type, e.g. workflow.' },
            resource_id: { type: 'string', description: 'Filter by resource ID.' },
            action: {
              type: 'string',
              description: 'Filter by action name, e.g. workflow.create, workflow.update, workflow.delete, workflow.import, workflow.duplicate, workflow.restore, workflow.replay.',
            },
          },
          required: [],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'get_workflow_audit_logs',
        description: 'Query audit logs specifically for a single workflow owned by the authenticated user.',
        parameters: {
          type: 'object',
          properties: {
            workflowId: { type: 'string', description: 'Workflow ID.' },
            limit: { type: 'number', description: 'Maximum number of audit logs to return (1-100, default 50).' },
          },
          required: ['workflowId'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'cancel_workflow_run',
        description: 'Cancel an active or running workflow run execution trace and record a cancellation audit event.',
        parameters: {
          type: 'object',
          properties: {
            workflowId: { type: 'string', description: 'Workflow ID.' },
            runId: { type: 'string', description: 'Run ID to cancel.' },
          },
          required: ['workflowId', 'runId'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'prune_audit_logs',
        description: 'Prune / delete historical audit logs older than a specified ISO timestamp for data retention management.',
        parameters: {
          type: 'object',
          properties: {
            before: {
              type: 'string',
              description: 'ISO 8601 date timestamp (records created before this date will be pruned).',
            },
            limit: {
              type: 'number',
              description: 'Maximum records to delete (1-1000, default 500).',
            },
          },
          required: ['before'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'trigger_webhook',
        description: 'Trigger an active workflow via its webhook endpoint, verifying optional HMAC-SHA256 signature headers when configured.',
        parameters: {
          type: 'object',
          properties: {
            workflowId: { type: 'string' },
            payload: { type: 'object' },
          },
          required: ['workflowId'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'get_admin_stats_summary',
        description: 'Fetch owner-only ShadowFlow progress dashboard summary across visits, downloads, signups, product usage, payments status, and GitHub repo stats.',
        parameters: {
          type: 'object',
          properties: {
            range: { type: 'string', description: 'Time window: 7d, 30d, or 90d (default 30d).' },
          },
          required: [],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'get_admin_stats_timeseries',
        description: 'Fetch daily time series points for ShadowFlow owner progress charts.',
        parameters: {
          type: 'object',
          properties: {
            metric: {
              type: 'string',
              description: 'Metric name: visits, unique_visitors, downloads, signups, runs, ai_usage, clones, or repo_views.',
            },
            range: { type: 'string', description: 'Time window: 7d, 30d, or 90d (default 30d).' },
          },
          required: ['metric'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'get_admin_stats_repo',
        description: 'Fetch synced GitHub repository clones, views, stars, forks, watchers, and release downloads for ShadowFlow.',
        parameters: {
          type: 'object',
          properties: {
            range: { type: 'string', description: 'Time window: 7d, 30d, or 90d (default 30d).' },
          },
          required: [],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'get_admin_stats_payments',
        description: 'Fetch payment connection status, plan change breakdown, and recorded payment events.',
        parameters: {
          type: 'object',
          properties: {
            range: { type: 'string', description: 'Time window: 7d, 30d, or 90d (default 30d).' },
          },
          required: [],
        },
      },
    },
  ],
};

// ----------------------------------------------------------------------------
// Cryptographic Helpers (Web Crypto API)
// ----------------------------------------------------------------------------

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < hex.length; i += 2) {
    bytes[i / 2] = parseInt(hex.substring(i, i + 2), 16);
  }
  return bytes;
}

function timingSafeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const aBytes = enc.encode(a);
  const bBytes = enc.encode(b);
  const maxLen = Math.max(aBytes.length, bBytes.length);
  let diff = aBytes.length ^ bBytes.length;
  for (let i = 0; i < maxLen; i++) {
    diff |= (aBytes[i] ?? 0) ^ (bBytes[i] ?? 0);
  }
  return diff === 0;
}

async function computeHmacSha256Hex(secret: string, payload: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(payload));
  return bytesToHex(new Uint8Array(sig));
}

function randomId(prefix: string): string {
  return `${prefix}_${Date.now()}_${bytesToHex(crypto.getRandomValues(new Uint8Array(6)))}`;
}

const BLOG_SLUG_REDIRECTS: Record<string, string> = {
  'production-playbook-for-security-incident-response-and-automated': 'automated-soc-incident-response-workflow',
  'how-to-build-security-incident-response-and-automated-soc-triage': 'automated-soc-incident-response-workflow',
  'step-by-step-implementation-of-automated-e-commerce-order-fulfill': 'automated-ecommerce-order-fulfillment-workflow',
  'cost-and-latency-benchmarks-for-automated-e-commerce-order-fulfil': 'automated-ecommerce-order-fulfillment-workflow',
  'architectural-guide-to-automated-e-commerce-order-fulfillment-inv': 'automated-ecommerce-order-fulfillment-workflow',
  'production-playbook-for-automated-e-commerce-order-fulfillment-in': 'automated-ecommerce-order-fulfillment-workflow',
  'how-to-build-automated-e-commerce-order-fulfillment-inventory-syn': 'automated-ecommerce-order-fulfillment-workflow',
  'step-by-step-implementation-of-healthcare-patient-triage-and-hl7': 'healthcare-patient-triage-hl7-workflow-automation',
  'cost-and-latency-benchmarks-for-healthcare-patient-triage-and-hl7': 'healthcare-patient-triage-hl7-workflow-automation',
  'architectural-guide-to-healthcare-patient-triage-and-hl7-message': 'healthcare-patient-triage-hl7-workflow-automation',
  'production-playbook-for-healthcare-patient-triage-and-hl7-message': 'healthcare-patient-triage-hl7-workflow-automation',
  'how-to-build-healthcare-patient-triage-and-hl7-message-routing-wi': 'healthcare-patient-triage-hl7-workflow-automation',
  'step-by-step-implementation-of-real-time-financial-fraud-detectio': 'real-time-financial-fraud-detection-workflow',
  'cost-and-latency-benchmarks-for-real-time-financial-fraud-detecti': 'real-time-financial-fraud-detection-workflow',
  'architectural-guide-to-real-time-financial-fraud-detection-pipeli': 'real-time-financial-fraud-detection-workflow',
  'production-playbook-for-real-time-financial-fraud-detection-pipel': 'real-time-financial-fraud-detection-workflow',
  'how-to-build-real-time-financial-fraud-detection-pipelines-with-s': 'real-time-financial-fraud-detection-workflow',
};

function sanitizeGeneratedSeoMarkdown(md: string): string {
  const cleanedLines = md
    .replace(/\r\n/g, '\n')
    .split('\n')
    .filter((line, idx) => {
      if (idx > 2) return true;
      return !/^(?:certainly!|absolutely!|of course!|sure!|here(?:'s| is) (?:the|your|an) )/i.test(line.trim());
    });
  const replacements: Array<[RegExp, string]> = [
    [/\butilize\b/gi, 'use'],
    [/\butilizes\b/gi, 'uses'],
    [/\butilizing\b/gi, 'using'],
    [/\butilization\b/gi, 'use'],
    [/\bleverage\b/gi, 'use'],
    [/\bleverages\b/gi, 'uses'],
    [/\bleveraging\b/gi, 'using'],
    [/\bfacilitate\b/gi, 'help'],
    [/\bfacilitates\b/gi, 'helps'],
    [/\bshowcase\b/gi, 'show'],
    [/\bdelve into\b/gi, 'examine'],
    [/\bdelve\b/gi, 'examine'],
    [/\brobust\b/gi, 'reliable'],
    [/\bseamless\b/gi, 'direct'],
    [/\bseamlessly\b/gi, 'directly'],
    [/\bpivotal\b/gi, 'central'],
    [/\btapestry\b/gi, 'mix'],
    [/\bin today's digital landscape,?\s*/gi, ''],
    [/\bin conclusion,?\s*/gi, ''],
  ];
  let out = cleanedLines.join('\n').trim();
  for (const [pattern, replacement] of replacements) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

function isInternalRequest(request: Request, env: Env, allowAdminKey = false): boolean {
  const candidates = [env.SEO_BOT_SECRET, env.JWT_SECRET].filter(
    (s): s is string => typeof s === 'string' && s.length > 0
  );
  if (candidates.length === 0) return false;
  const internalSecret = request.headers.get('x-internal-secret');
  if (internalSecret && candidates.some((secret) => timingSafeEqual(internalSecret, secret))) {
    return true;
  }
  if (allowAdminKey) {
    const adminKey = request.headers.get('x-admin-key');
    if (adminKey && candidates.some((secret) => timingSafeEqual(adminKey, secret))) {
      return true;
    }
  }
  return false;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlToBytes(str: string): Uint8Array<ArrayBuffer> {
  let base64 = str.replace(/-/g, '+').replace(/_/g, '/');
  while (base64.length % 4) {
    base64 += '=';
  }
  const binary = atob(base64);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function base64UrlEncode(str: string): string {
  return bytesToBase64Url(new TextEncoder().encode(str));
}

function base64UrlDecode(str: string): string {
  return new TextDecoder().decode(base64UrlToBytes(str));
}

async function hashPassword(password: string, saltHex?: string): Promise<{ hash: string; salt: string }> {
  const salt = saltHex ? hexToBytes(saltHex) : crypto.getRandomValues(new Uint8Array(16));
  const encoder = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    encoder.encode(password),
    { name: 'PBKDF2' },
    false,
    ['deriveBits']
  );
  const key = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt,
      iterations: 50000,
      hash: 'SHA-256',
    },
    keyMaterial,
    256
  );
  return {
    hash: bytesToHex(new Uint8Array(key)),
    salt: bytesToHex(salt),
  };
}

async function createJWT(payload: Record<string, unknown>, secret: string): Promise<string> {
  const header = { alg: 'HS256', typ: 'JWT' };
  const encodedHeader = base64UrlEncode(JSON.stringify(header));
  // Set the 30-day default before spreading payload so explicit short-lived claims (e.g. 2FA challenge exp) win.
  const defaultExp = Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 30;
  const encodedPayload = base64UrlEncode(JSON.stringify({ exp: defaultExp, ...payload }));
  const data = `${encodedHeader}.${encodedPayload}`;

  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const signature = await crypto.subtle.sign('HMAC', key, enc.encode(data));
  const encodedSignature = bytesToBase64Url(new Uint8Array(signature));
  return `${data}.${encodedSignature}`;
}

async function verifyJWT(token: string, secret: string): Promise<UserPayload | null> {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const [header, payload, signature] = parts;
    const parsedHeader = JSON.parse(base64UrlDecode(header)) as { alg?: string };
    if (parsedHeader.alg !== 'HS256') return null;

    const data = `${header}.${payload}`;
    const enc = new TextEncoder();
    const key = await crypto.subtle.importKey(
      'raw',
      enc.encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['verify']
    );
    const expectedSig = base64UrlToBytes(signature);
    const isValid = await crypto.subtle.verify('HMAC', key, expectedSig, enc.encode(data));
    if (!isValid) return null;

    const decoded = JSON.parse(base64UrlDecode(payload)) as UserPayload & { exp?: number };
    if (typeof decoded.exp !== 'number' || decoded.exp < Math.floor(Date.now() / 1000)) {
      return null;
    }
    return {
      id: decoded.id,
      email: decoded.email,
      display_name: decoded.display_name,
      type: decoded.type,
    };
  } catch {
    return null;
  }
}

async function getAuthUser(request: Request, env: Env): Promise<UserPayload | null> {
  const authHeader = request.headers.get('Authorization') || '';
  if (!authHeader.startsWith('Bearer ')) return null;
  const token = authHeader.replace('Bearer ', '').trim();
  if (!env.JWT_SECRET) return null;
  const user = await verifyJWT(token, env.JWT_SECRET);
  if (!user || user.type === '2fa_challenge') return null;
  return user;
}

// ----------------------------------------------------------------------------
// RFC 6238 TOTP & Two-Factor Authentication (Web Crypto)
// ----------------------------------------------------------------------------

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32ToBytes(base32: string): Uint8Array {
  const clean = base32.toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];

  for (let i = 0; i < clean.length; i++) {
    const idx = BASE32_ALPHABET.indexOf(clean[i]);
    if (idx === -1) continue;
    value = (value << 5) | idx;
    bits += 5;

    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return new Uint8Array(bytes);
}

function bytesToBase32(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let output = '';

  for (let i = 0; i < bytes.length; i++) {
    value = (value << 8) | bytes[i];
    bits += 8;

    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }

  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

async function generateHOTP(secretBase32: string, counter: number): Promise<string> {
  const keyBytes = base32ToBytes(secretBase32);
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    keyBytes,
    { name: 'HMAC', hash: 'SHA-1' },
    false,
    ['sign']
  );

  const counterBuffer = new ArrayBuffer(8);
  const counterView = new DataView(counterBuffer);
  const high = Math.floor(counter / 0x100000000);
  const low = counter >>> 0;
  counterView.setUint32(0, high, false);
  counterView.setUint32(4, low, false);

  const hmac = await crypto.subtle.sign('HMAC', cryptoKey, counterBuffer);
  const hmacBytes = new Uint8Array(hmac);

  const offset = hmacBytes[hmacBytes.length - 1] & 0x0f;
  const codeInt =
    ((hmacBytes[offset] & 0x7f) << 24) |
    ((hmacBytes[offset + 1] & 0xff) << 16) |
    ((hmacBytes[offset + 2] & 0xff) << 8) |
    (hmacBytes[offset + 3] & 0xff);

  const otp = codeInt % 1000000;
  return otp.toString().padStart(6, '0');
}

async function verifyTOTP(secretBase32: string, token: string, window = 1, timeStepSeconds = 30): Promise<boolean> {
  const trimmed = token?.trim();
  if (!trimmed || trimmed.length !== 6) return false;
  const currentCounter = Math.floor(Date.now() / 1000 / timeStepSeconds);
  let matched = false;

  for (let offset = -window; offset <= window; offset++) {
    const expected = await generateHOTP(secretBase32, currentCounter + offset);
    if (timingSafeEqual(expected, trimmed)) {
      matched = true;
    }
  }
  return matched;
}

async function hashBackupCode(code: string): Promise<string> {
  const norm = code.toUpperCase().replace(/[^A-Z0-9]/g, '');
  const data = new TextEncoder().encode(norm);
  const hash = await crypto.subtle.digest('SHA-256', data);
  return bytesToHex(new Uint8Array(hash));
}

async function generateHashedBackupCodes(count = 8): Promise<{ plainCodes: string[]; hashedCodes: string[] }> {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const plainCodes: string[] = [];
  const hashedCodes: string[] = [];

  for (let i = 0; i < count; i++) {
    const rand = crypto.getRandomValues(new Uint8Array(8));
    let code = '';
    for (let j = 0; j < 8; j++) {
      code += chars[rand[j] % chars.length];
      if (j === 3) code += '-';
    }
    plainCodes.push(code);
    hashedCodes.push(await hashBackupCode(code));
  }

  return { plainCodes, hashedCodes };
}

async function verifyBackupCode(code: string, hashedCodes: string[]): Promise<{ valid: boolean; remainingHashedCodes: string[] }> {
  const normHash = await hashBackupCode(code);
  let matchIndex = -1;
  for (let i = 0; i < hashedCodes.length; i++) {
    if (typeof hashedCodes[i] === 'string' && timingSafeEqual(hashedCodes[i], normHash)) {
      matchIndex = i;
    }
  }
  if (matchIndex !== -1) {
    const remaining = [...hashedCodes];
    remaining.splice(matchIndex, 1);
    return { valid: true, remainingHashedCodes: remaining };
  }
  return { valid: false, remainingHashedCodes: hashedCodes };
}

function generateNumericOTP(length = 6): string {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  let otp = '';
  for (let i = 0; i < length; i++) {
    otp += (bytes[i] % 10).toString();
  }
  return otp;
}

function maskEmail(email: string): string {
  const parts = email.split('@');
  if (parts.length !== 2) return email;
  const name = parts[0];
  const domain = parts[1];
  const maskedName = name.length <= 2 ? name[0] + '***' : name[0] + '***' + name[name.length - 1];
  return `${maskedName}@${domain}`;
}

async function send2FAEmail(env: Env, toEmail: string, code: string): Promise<boolean> {
  if (!env.RESEND_API_KEY) {
    console.warn('[2FA] RESEND_API_KEY not configured; cannot deliver email code');
    return false;
  }

  const html = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #0b0f17; color: #f1f5f9; padding: 24px; margin: 0; }
    .card { background-color: #111827; border: 1px solid #1f2937; border-radius: 12px; padding: 32px; max-width: 480px; margin: 0 auto; }
    .logo { color: #10b981; font-weight: 800; font-size: 20px; letter-spacing: -0.5px; margin-bottom: 24px; }
    .title { font-size: 18px; font-weight: 600; margin-bottom: 8px; color: #ffffff; }
    .desc { font-size: 14px; color: #94a3b8; line-height: 1.5; margin-bottom: 24px; }
    .code-box { background: #1e293b; border: 1px solid #334155; border-radius: 8px; padding: 18px; text-align: center; font-size: 32px; font-weight: 700; letter-spacing: 8px; color: #38bdf8; font-family: monospace; margin-bottom: 24px; }
    .expiry { font-size: 12px; color: #64748b; text-align: center; margin-bottom: 24px; }
    .footer { font-size: 11px; color: #475569; border-top: 1px solid #1f2937; padding-top: 16px; margin-top: 24px; text-align: center; }
  </style>
</head>
<body>
  <div class="card">
    <div class="logo">⚡ Shadow Flow Security</div>
    <div class="title">Two-Factor Authentication Code</div>
    <p class="desc">You are signing in to your Shadow Flow account. Use the one-time verification code below to verify your identity.</p>
    <div class="code-box">${code}</div>
    <div class="expiry">This code expires in 10 minutes. If you did not request this verification, please secure your password.</div>
    <div class="footer">Shadow Flow — Serverless Edge Automation Platform (shadowflow.work)</div>
  </div>
</body>
</html>`;

  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${env.RESEND_API_KEY}`,
      },
      body: JSON.stringify({
        from: 'Shadow Flow Security <support@shadowflow.work>',
        to: toEmail,
        subject: `Your Shadow Flow Verification Code: ${code}`,
        html,
        text: `Your Shadow Flow verification code is: ${code}. It expires in 10 minutes.`,
      }),
    });
    return res.ok;
  } catch (err) {
    console.error('[2FA] Failed to dispatch email via Resend:', err);
    return false;
  }
}

// ----------------------------------------------------------------------------
// Email verification
// Tokens are 256-bit random values. Only the SHA-256 hash is stored, so a read of
// the database cannot be turned into working verification links.
// ----------------------------------------------------------------------------

const EMAIL_VERIFY_TTL_MS = 24 * 60 * 60 * 1000;
const EMAIL_VERIFY_RESEND_COOLDOWN_MS = 60 * 1000;
const EMAIL_VERIFY_MAX_PER_DAY = 5;
const APP_ORIGIN = 'https://shadowflow.work';

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return bytesToHex(new Uint8Array(digest));
}

/**
 * Accounts created before verification existed were backfilled as verified, so a
 * missing row or a lookup error counts as verified. This keeps a database hiccup
 * from locking real users out.
 */
async function isEmailVerified(userId: string, env: Env): Promise<boolean> {
  try {
    const row = (await env.DB.prepare('SELECT email_verified FROM users WHERE id = ?').bind(userId).first()) as {
      email_verified: number;
    } | null;
    return row ? row.email_verified !== 0 : true;
  } catch {
    return true;
  }
}

async function sendVerificationEmail(env: Env, toEmail: string, token: string): Promise<boolean> {
  if (!env.RESEND_API_KEY) {
    console.error('[Verify] RESEND_API_KEY is not configured, verification email not sent');
    return false;
  }
  const link = `${APP_ORIGIN}/verify-email?token=${token}`;
  const html = `<!DOCTYPE html>
<html>
<body style="margin:0;padding:24px;background:#0b0f19;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#e2e8f0;">
  <div style="max-width:480px;margin:0 auto;background:#111827;border:1px solid #1f2937;border-radius:12px;padding:32px;">
    <div style="font-size:18px;font-weight:700;color:#38bdf8;margin-bottom:16px;">Shadow Flow</div>
    <div style="font-size:20px;font-weight:600;margin-bottom:12px;">Confirm your email address</div>
    <p style="font-size:14px;line-height:1.6;color:#94a3b8;">Click the button below to confirm this address and finish setting up your Shadow Flow account. The link works once and expires in 24 hours.</p>
    <p style="margin:24px 0;"><a href="${link}" style="background:#2563eb;color:#ffffff;text-decoration:none;padding:12px 22px;border-radius:8px;font-weight:600;font-size:14px;display:inline-block;">Confirm email</a></p>
    <p style="font-size:12px;color:#64748b;word-break:break-all;">If the button does not work, paste this link into your browser:<br>${link}</p>
    <p style="font-size:12px;color:#64748b;margin-top:24px;">If you did not create a Shadow Flow account, you can ignore this email and nothing will happen.</p>
  </div>
</body>
</html>`;

  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${env.RESEND_API_KEY}`,
      },
      body: JSON.stringify({
        from: 'Shadow Flow <support@shadowflow.work>',
        to: toEmail,
        subject: 'Confirm your Shadow Flow email address',
        html,
        text: `Confirm your Shadow Flow email address by opening this link (valid for 24 hours, single use):\n${link}\n\nIf you did not create an account, ignore this email.`,
      }),
    });
    return res.ok;
  } catch (err) {
    console.error('[Verify] Failed to dispatch verification email via Resend:', err);
    return false;
  }
}

/** Retires any open tokens for the user, stores a fresh hashed one, and emails the link. */
async function issueVerificationEmail(env: Env, userId: string, email: string): Promise<boolean> {
  const rawBytes = crypto.getRandomValues(new Uint8Array(32));
  const token = bytesToHex(rawBytes);
  const tokenHash = await sha256Hex(token);
  const now = new Date();
  const nowIso = now.toISOString();
  const expiresAt = new Date(now.getTime() + EMAIL_VERIFY_TTL_MS).toISOString();

  await env.DB.batch([
    env.DB.prepare('UPDATE email_verifications SET used_at = ? WHERE user_id = ? AND used_at IS NULL').bind(nowIso, userId),
    env.DB.prepare(
      'INSERT INTO email_verifications (id, user_id, email, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    ).bind(crypto.randomUUID(), userId, email, tokenHash, expiresAt, nowIso),
  ]);

  return sendVerificationEmail(env, email, token);
}

/** Returns the signed-in user, or a ready-made 401/403 response when they may not proceed. */
async function requireVerifiedUser(
  request: Request,
  env: Env
): Promise<{ user: UserPayload; response?: undefined } | { user?: undefined; response: Response }> {
  const user = await getAuthUser(request, env);
  if (!user) {
    return { response: jsonResponse({ error: 'Unauthorized' }, 401, request) };
  }
  if (!(await isEmailVerified(user.id, env))) {
    return {
      response: jsonResponse(
        {
          error: 'Please confirm your email address to use this feature. Check your inbox for the verification link.',
          code: 'EMAIL_NOT_VERIFIED',
        },
        403,
        request
      ),
    };
  }
  return { user };
}

async function getEffectiveUserId(
  request: Request,
  env: Env
): Promise<{ userId: string; isAuthenticated: boolean; emailVerified: boolean }> {
  // Rely strictly on Cloudflare edge-injected header to prevent IP spoofing
  const ip = request.headers.get('cf-connecting-ip') || 'guest';
  const ipUserId = `ip_${ip.replace(/[^a-zA-Z0-9_.-]/g, '_')}`;

  const user = await getAuthUser(request, env);
  if (user) {
    if (await isEmailVerified(user.id, env)) {
      return { userId: user.id, isAuthenticated: true, emailVerified: true };
    }
    // Unverified accounts share the per-IP free quota, so throwaway signups
    // cannot multiply the daily AI allowance.
    return { userId: ipUserId, isAuthenticated: true, emailVerified: false };
  }
  return { userId: ipUserId, isAuthenticated: false, emailVerified: false };
}

async function getUserPlan(userId: string, env: Env): Promise<{ plan: string; limit: number }> {
  if (userId.startsWith('ip_')) {
    return { plan: 'free', limit: 20 };
  }
  try {
    const sub = (await env.DB.prepare('SELECT plan FROM user_subscriptions WHERE user_id = ?').bind(userId).first()) as { plan: string } | null;
    const plan = (sub?.plan || 'free').toLowerCase();
    if (plan === 'starter') return { plan: 'starter', limit: 50 };
    if (plan === 'pro') return { plan: 'pro', limit: 100 };
    if (plan === 'max' || plan === 'enterprise') return { plan: 'max', limit: 999999 };
    return { plan: 'free', limit: 20 };
  } catch {
    return { plan: 'free', limit: 20 };
  }
}

async function checkAndIncrementUsage(
  userId: string,
  env: Env
): Promise<{ allowed: boolean; plan: string; limit: number; used: number; remaining: number }> {
  const { plan, limit } = await getUserPlan(userId, env);
  const today = new Date().toISOString().slice(0, 10);

  let currentUsage = 0;
  try {
    const row = (await env.DB.prepare('SELECT count FROM ai_usage WHERE user_id = ? AND request_date = ?').bind(userId, today).first()) as { count: number } | null;
    currentUsage = row?.count || 0;
  } catch {
    // Usage lookup fallback
  }

  if (limit < 999999 && currentUsage >= limit) {
    return { allowed: false, plan, limit, used: currentUsage, remaining: 0 };
  }

  // Increment usage
  try {
    const usageId = `${userId}_${today}`;
    await env.DB.prepare(
      'INSERT INTO ai_usage (id, user_id, request_date, count) VALUES (?, ?, ?, 1) ON CONFLICT(user_id, request_date) DO UPDATE SET count = count + 1'
    ).bind(usageId, userId, today).run();
  } catch {
    // Usage increment fallback
  }

  const nextUsed = currentUsage + 1;
  const remaining = limit >= 999999 ? 999999 : Math.max(0, limit - nextUsed);
  return { allowed: true, plan, limit, used: nextUsed, remaining };
}

async function callGroqAI(
  messages: Array<{ role: string; content: string }>,
  isJson: boolean,
  env: Env
): Promise<{ content: string; model: string }> {
  if (env.GROQ_API_KEY) {
    const candidateModels = ['qwen/qwen3.8-27b', 'openai/gpt-oss-120b', 'openai/gpt-oss-20b'];
    for (const model of candidateModels) {
      try {
        const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${env.GROQ_API_KEY}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model,
            messages,
            response_format: isJson ? { type: 'json_object' } : undefined,
            temperature: 0.2,
            max_tokens: 2048,
          }),
        });

        if (response.ok) {
          const data = (await response.json()) as { choices?: Array<{ message?: { content?: string } }> };
          const content = data.choices?.[0]?.message?.content;
          if (content) {
            return { content, model: `Groq (${model})` };
          }
        }
      } catch (e) {
        console.error(`Groq model ${model} error, trying next:`, e);
      }
    }
  }

  // Fallback to Cloudflare Workers AI if available
  if (env.AI) {
    try {
      const aiResponse = (await env.AI.run('@cf/meta/llama-3.1-8b-instruct', {
        messages,
        max_tokens: 1024,
      })) as { response?: string };
      return { content: aiResponse.response || JSON.stringify(aiResponse), model: 'Cloudflare Workers AI (@cf/meta/llama-3.1-8b-instruct)' };
    } catch (e) {
      console.error('Cloudflare AI fallback error:', e);
    }
  }

  throw new Error('AI engine service currently unavailable');
}

// ----------------------------------------------------------------------------
// Progress Dashboard, Analytics, Downloads, Payments & GitHub Sync Helpers
// ----------------------------------------------------------------------------

type AdminAuthResult =
  | { ok: true; adminEmail: string }
  | { ok: false; status: 401 | 403; error: string };

async function requireAdmin(request: Request, env: Env): Promise<AdminAuthResult> {
  if (isInternalRequest(request, env, true)) {
    return { ok: true, adminEmail: 'internal-admin' };
  }
  const user = await getAuthUser(request, env);
  if (!user) {
    return { ok: false, status: 401, error: 'Authentication required' };
  }
  const allowed = (env.ADMIN_EMAILS || '')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  if (allowed.length === 0 || !allowed.includes(user.email.toLowerCase())) {
    return { ok: false, status: 403, error: 'Admin access required' };
  }
  return { ok: true, adminEmail: user.email };
}

interface RangeInfo {
  range: '7d' | '30d' | '90d';
  days: number;
  sinceDay: string;
}

function parseRangeParam(url: URL): RangeInfo {
  const raw = (url.searchParams.get('range') || '30d').toLowerCase();
  const range: '7d' | '30d' | '90d' = raw === '7d' || raw === '90d' ? raw : '30d';
  const days = range === '7d' ? 7 : range === '90d' ? 90 : 30;
  const sinceMs = Date.now() - (days - 1) * 86400 * 1000;
  const sinceDay = new Date(sinceMs).toISOString().slice(0, 10);
  return { range, days, sinceDay };
}

const BOT_UA_REGEX =
  /bot|crawler|spider|headless|slurp|bingpreview|lighthouse|pagespeed|uptime|monitor|python-urllib|wget|scrapy/i;

function isBotUserAgent(ua: string): boolean {
  return BOT_UA_REGEX.test(ua);
}

function extractReferrerDomain(rawRef: string, selfHost: string): string {
  const trimmed = rawRef.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    const normalizedSelf = selfHost.toLowerCase().replace(/^www\./, '');
    if (!host || host === normalizedSelf || host === 'shadowflow.work') {
      return '';
    }
    return host.slice(0, 120);
  } catch {
    return '';
  }
}

const trackRateLimitBuckets = new Map<string, { count: number; resetAt: number }>();

function checkTrackRateLimit(visitorHash: string): boolean {
  const now = Date.now();
  if (trackRateLimitBuckets.size > 5000) {
    for (const [k, v] of trackRateLimitBuckets.entries()) {
      if (v.resetAt <= now) trackRateLimitBuckets.delete(k);
    }
  }
  const current = trackRateLimitBuckets.get(visitorHash);
  if (!current || current.resetAt <= now) {
    trackRateLimitBuckets.set(visitorHash, { count: 1, resetAt: now + 60_000 });
    return true;
  }
  if (current.count >= 60) {
    return false;
  }
  current.count += 1;
  return true;
}

const authRateLimitBuckets = new Map<string, { count: number; resetAt: number }>();

function checkAuthRateLimit(bucketKey: string | null, maxAttempts: number, windowMs = 15 * 60_000): boolean {
  if (!bucketKey) return true;
  const now = Date.now();
  if (authRateLimitBuckets.size > 5000) {
    for (const [k, v] of authRateLimitBuckets.entries()) {
      if (v.resetAt <= now) authRateLimitBuckets.delete(k);
    }
  }
  const current = authRateLimitBuckets.get(bucketKey);
  if (!current || current.resetAt <= now) {
    authRateLimitBuckets.set(bucketKey, { count: 1, resetAt: now + windowMs });
    return true;
  }
  if (current.count >= maxAttempts) {
    return false;
  }
  current.count += 1;
  return true;
}

function getAuthRateKey(request: Request, env: Env, bucket: string): string | null {
  const ip = request.headers.get('cf-connecting-ip');
  if (!ip && env.ENVIRONMENT === 'test') {
    return null;
  }
  return `${bucket}:${ip || 'anonymous'}`;
}

function isSafeRelativeRedirect(raw: string | null): string {
  if (!raw) return '/dashboard';
  const trimmed = raw.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed.includes('\\')) {
    return '/dashboard';
  }
  return trimmed.slice(0, 200);
}

function oauthRedirectResponse(targetUrl: string): Response {
  return new Response(null, {
    status: 302,
    headers: {
      Location: targetUrl,
      'Cache-Control': 'no-store, private',
      'Referrer-Policy': 'no-referrer',
    },
  });
}

function oauthErrorRedirect(url: URL, msg: string): Response {
  return oauthRedirectResponse(`${url.origin}/login#oauth_error=${encodeURIComponent(msg)}`);
}

async function computePkceChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return bytesToBase64Url(new Uint8Array(digest));
}

async function fetchGitHubJson<T>(path: string, token: string): Promise<T> {
  const res = await fetch(`https://api.github.com${path}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'ShadowFlow-Worker/2.0',
      'X-GitHub-Api-Version': '2022-11-28',
    },
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`GitHub API ${path} returned ${res.status}: ${text.slice(0, 200)}`);
  }
  return (await res.json()) as T;
}

async function syncGitHubRepoStats(
  env: Env
): Promise<{ ok: true; repo: string; daysSynced: number; snapshot: Record<string, unknown> } | { ok: false; status: number; error: string }> {
  if (!env.GITHUB_TOKEN) {
    return { ok: false, status: 503, error: 'GITHUB_TOKEN secret is not configured on Worker' };
  }
  const repo = (env.GITHUB_REPO || 'muhdfaisalwork-gif/shadowflow').trim();
  const [meta, clonesData, viewsData, referrersData, releasesData] = await Promise.all([
    fetchGitHubJson<Record<string, unknown>>(`/repos/${repo}`, env.GITHUB_TOKEN),
    fetchGitHubJson<{ count?: number; uniques?: number; clones?: Array<{ timestamp?: string; count?: number; uniques?: number }> }>(
      `/repos/${repo}/traffic/clones`,
      env.GITHUB_TOKEN
    ),
    fetchGitHubJson<{ count?: number; uniques?: number; views?: Array<{ timestamp?: string; count?: number; uniques?: number }> }>(
      `/repos/${repo}/traffic/views`,
      env.GITHUB_TOKEN
    ),
    fetchGitHubJson<Array<Record<string, unknown>>>(`/repos/${repo}/traffic/popular/referrers`, env.GITHUB_TOKEN),
    fetchGitHubJson<Array<{ assets?: Array<{ download_count?: number }> }>>(`/repos/${repo}/releases`, env.GITHUB_TOKEN),
  ]);

  const stars = Number(meta.stargazers_count || 0);
  const forks = Number(meta.forks_count || 0);
  const watchers = Number(meta.subscribers_count ?? meta.watchers_count ?? 0);
  const openIssues = Number(meta.open_issues_count || 0);

  let releaseDownloads = 0;
  if (Array.isArray(releasesData)) {
    for (const rel of releasesData) {
      for (const asset of rel.assets || []) {
        releaseDownloads += Number(asset.download_count || 0);
      }
    }
  }

  const referrersJson = JSON.stringify(Array.isArray(referrersData) ? referrersData : []);
  const daily = new Map<string, { clonesCount: number; clonesUniques: number; viewsCount: number; viewsUniques: number }>();

  for (const c of clonesData.clones || []) {
    const day = String(c.timestamp || '').slice(0, 10);
    if (!day) continue;
    const cur = daily.get(day) || { clonesCount: 0, clonesUniques: 0, viewsCount: 0, viewsUniques: 0 };
    cur.clonesCount = Number(c.count || 0);
    cur.clonesUniques = Number(c.uniques || 0);
    daily.set(day, cur);
  }
  for (const v of viewsData.views || []) {
    const day = String(v.timestamp || '').slice(0, 10);
    if (!day) continue;
    const cur = daily.get(day) || { clonesCount: 0, clonesUniques: 0, viewsCount: 0, viewsUniques: 0 };
    cur.viewsCount = Number(v.count || 0);
    cur.viewsUniques = Number(v.uniques || 0);
    daily.set(day, cur);
  }

  const nowIso = new Date().toISOString();
  if (daily.size === 0) {
    daily.set(nowIso.slice(0, 10), { clonesCount: 0, clonesUniques: 0, viewsCount: 0, viewsUniques: 0 });
  }

  const stmts: D1PreparedStatement[] = [];
  const sortedDays = Array.from(daily.keys()).sort();
  for (const day of sortedDays) {
    const m = daily.get(day)!;
    stmts.push(
      env.DB.prepare(
        `INSERT OR REPLACE INTO repo_stats_daily (day, repo, stars, forks, watchers, open_issues, clones_count, clones_uniques, views_count, views_uniques, release_downloads, top_referrers, synced_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        day,
        repo,
        stars,
        forks,
        watchers,
        openIssues,
        m.clonesCount,
        m.clonesUniques,
        m.viewsCount,
        m.viewsUniques,
        releaseDownloads,
        referrersJson,
        nowIso
      )
    );
  }

  if (stmts.length > 0) {
    await env.DB.batch(stmts);
  }

  const latestDay = sortedDays[sortedDays.length - 1];
  const latestMetrics = daily.get(latestDay)!;
  return {
    ok: true,
    repo,
    daysSynced: stmts.length,
    snapshot: {
      day: latestDay,
      repo,
      stars,
      forks,
      watchers,
      openIssues,
      clonesCount: latestMetrics.clonesCount,
      clonesUniques: latestMetrics.clonesUniques,
      viewsCount: latestMetrics.viewsCount,
      viewsUniques: latestMetrics.viewsUniques,
      releaseDownloads,
      syncedAt: nowIso,
    },
  };
}

async function buildAdminSummary(env: Env, rangeInfo: RangeInfo): Promise<Record<string, unknown>> {
  const { range, days, sinceDay } = rangeInfo;
  const repoName = (env.GITHUB_REPO || 'muhdfaisalwork-gif/shadowflow').trim();
  const paymentsConfigured = Boolean(env.KELVIQ_WEBHOOK_SECRET || env.PAYMENTS_WEBHOOK_SECRET);
  const paymentsProvider = env.PAYMENTS_PROVIDER || (env.KELVIQ_WEBHOOK_SECRET ? 'kelviq' : paymentsConfigured ? 'custom' : 'none');

  const [
    viewsAgg,
    topPathsRes,
    topReferrersRes,
    topCountriesRes,
    downloadsByAssetRes,
    usersTotalRow,
    usersNewRow,
    workflowsTotalRow,
    workflowsNewRow,
    runsByStatusRes,
    aiUsageRow,
    blogsTotalRow,
    planBreakdownRes,
    paymentsAggRow,
    repoLatestRow,
    repoRangeAggRow,
  ] = await Promise.all([
    env.DB.prepare(
      `SELECT COUNT(*) as totalViews, COUNT(DISTINCT visitor_hash) as uniqueVisitors, SUM(CASE WHEN path LIKE '/blog%' THEN 1 ELSE 0 END) as blogViews, SUM(CASE WHEN path LIKE '/llms%' THEN 1 ELSE 0 END) as llmsViews FROM page_views WHERE day >= ?`
    )
      .bind(sinceDay)
      .first<Record<string, unknown>>(),
    env.DB.prepare('SELECT path, COUNT(*) as views FROM page_views WHERE day >= ? GROUP BY path ORDER BY views DESC LIMIT 10')
      .bind(sinceDay)
      .all<Record<string, unknown>>(),
    env.DB.prepare(
      `SELECT referrer_domain as domain, COUNT(*) as views FROM page_views WHERE day >= ? AND referrer_domain != '' GROUP BY referrer_domain ORDER BY views DESC LIMIT 10`
    )
      .bind(sinceDay)
      .all<Record<string, unknown>>(),
    env.DB.prepare('SELECT country, COUNT(*) as views FROM page_views WHERE day >= ? GROUP BY country ORDER BY views DESC LIMIT 10')
      .bind(sinceDay)
      .all<Record<string, unknown>>(),
    env.DB.prepare('SELECT asset, COUNT(*) as count FROM downloads WHERE day >= ? GROUP BY asset ORDER BY count DESC LIMIT 10')
      .bind(sinceDay)
      .all<Record<string, unknown>>(),
    env.DB.prepare('SELECT COUNT(*) as total FROM users').first<Record<string, unknown>>(),
    env.DB.prepare('SELECT COUNT(*) as count FROM users WHERE created_at >= ?').bind(sinceDay).first<Record<string, unknown>>(),
    env.DB.prepare('SELECT COUNT(*) as total FROM workflows').first<Record<string, unknown>>(),
    env.DB.prepare('SELECT COUNT(*) as count FROM workflows WHERE created_at >= ?').bind(sinceDay).first<Record<string, unknown>>(),
    env.DB.prepare('SELECT status, COUNT(*) as count FROM workflow_runs GROUP BY status').all<Record<string, unknown>>(),
    env.DB.prepare('SELECT COALESCE(SUM(count), 0) as total FROM ai_usage WHERE request_date >= ?')
      .bind(sinceDay)
      .first<Record<string, unknown>>(),
    env.DB.prepare('SELECT COUNT(*) as total FROM blogs').first<Record<string, unknown>>(),
    env.DB.prepare('SELECT plan, COUNT(*) as users FROM user_subscriptions GROUP BY plan').all<Record<string, unknown>>(),
    env.DB.prepare(
      `SELECT COALESCE(SUM(CASE WHEN status = 'succeeded' THEN amount_cents ELSE 0 END), 0) as totalRevenueCents, SUM(CASE WHEN status = 'succeeded' THEN 1 ELSE 0 END) as succeededCount FROM payments WHERE created_at >= ?`
    )
      .bind(sinceDay)
      .first<Record<string, unknown>>(),
    env.DB.prepare(
      'SELECT day, repo, stars, forks, watchers, open_issues, clones_count, clones_uniques, views_count, views_uniques, release_downloads, top_referrers, synced_at FROM repo_stats_daily ORDER BY day DESC LIMIT 1'
    ).first<Record<string, unknown>>(),
    env.DB.prepare(
      'SELECT COALESCE(SUM(clones_count), 0) as clonesInRange, COALESCE(SUM(clones_uniques), 0) as uniqueClonersInRange, COALESCE(SUM(views_count), 0) as viewsInRange, COALESCE(SUM(views_uniques), 0) as uniqueViewersInRange FROM repo_stats_daily WHERE day >= ?'
    )
      .bind(sinceDay)
      .first<Record<string, unknown>>(),
  ]);

  const byAsset = (downloadsByAssetRes.results || []).map((r) => ({
    asset: String(r.asset || ''),
    count: Number(r.count || 0),
  }));
  const directDownloads = byAsset.reduce((acc, item) => acc + item.count, 0);
  const releaseDownloads = Number(repoLatestRow?.release_downloads || 0);
  const totalDownloads = directDownloads + releaseDownloads;

  const runsByStatus = (runsByStatusRes.results || []).map((r) => ({
    status: String(r.status || 'unknown'),
    count: Number(r.count || 0),
  }));
  const runsTotal = runsByStatus.reduce((acc, r) => acc + r.count, 0);

  return {
    range,
    days,
    sinceDay,
    visits: {
      totalViews: Number(viewsAgg?.totalViews || 0),
      uniqueVisitors: Number(viewsAgg?.uniqueVisitors || 0),
      blogViews: Number(viewsAgg?.blogViews || 0),
      llmsViews: Number(viewsAgg?.llmsViews || 0),
      topPaths: (topPathsRes.results || []).map((r) => ({
        path: String(r.path || '/'),
        views: Number(r.views || 0),
      })),
      topReferrers: (topReferrersRes.results || []).map((r) => ({
        domain: String(r.domain || ''),
        views: Number(r.views || 0),
      })),
      topCountries: (topCountriesRes.results || []).map((r) => ({
        country: String(r.country || 'XX'),
        views: Number(r.views || 0),
      })),
    },
    downloads: {
      directDownloads,
      releaseDownloads,
      totalDownloads,
      byAsset,
      ...(totalDownloads === 0
        ? { note: 'No GitHub releases or direct downloads recorded yet.' }
        : {}),
    },
    product: {
      usersTotal: Number(usersTotalRow?.total || 0),
      newSignupsInRange: Number(usersNewRow?.count || 0),
      workflowsTotal: Number(workflowsTotalRow?.total || 0),
      workflowsCreatedInRange: Number(workflowsNewRow?.count || 0),
      runsTotal,
      runsByStatus,
      aiRequestsInRange: Number(aiUsageRow?.total || 0),
      blogsPublished: Number(blogsTotalRow?.total || 0),
    },
    payments: {
      status: paymentsConfigured ? 'connected' : 'not_connected',
      provider: paymentsProvider,
      totalRevenueCents: Number(paymentsAggRow?.totalRevenueCents || 0),
      succeededCount: Number(paymentsAggRow?.succeededCount || 0),
      planBreakdown: (planBreakdownRes.results || []).map((r) => ({
        plan: String(r.plan || 'free'),
        users: Number(r.users || 0),
      })),
      note: paymentsConfigured
        ? 'Payments webhook active.'
        : 'Payments are on hold until a merchant provider is connected. Plan breakdown reflects user_subscriptions plan changes, not revenue.',
    },
    repo: {
      repo: String(repoLatestRow?.repo || repoName),
      status: repoLatestRow ? 'synced' : 'not_synced',
      stars: Number(repoLatestRow?.stars || 0),
      forks: Number(repoLatestRow?.forks || 0),
      watchers: Number(repoLatestRow?.watchers || 0),
      openIssues: Number(repoLatestRow?.open_issues || 0),
      clonesInRange: Number(repoRangeAggRow?.clonesInRange || 0),
      uniqueClonersInRange: Number(repoRangeAggRow?.uniqueClonersInRange || 0),
      viewsInRange: Number(repoRangeAggRow?.viewsInRange || 0),
      uniqueViewersInRange: Number(repoRangeAggRow?.uniqueViewersInRange || 0),
      releaseDownloads,
      syncedAt: repoLatestRow?.synced_at ? String(repoLatestRow.synced_at) : null,
    },
  };
}

const TIMESERIES_SQL: Record<string, string> = {
  visits: 'SELECT day, COUNT(*) as value FROM page_views WHERE day >= ? GROUP BY day ORDER BY day ASC',
  unique_visitors: 'SELECT day, COUNT(DISTINCT visitor_hash) as value FROM page_views WHERE day >= ? GROUP BY day ORDER BY day ASC',
  downloads: 'SELECT day, COUNT(*) as value FROM downloads WHERE day >= ? GROUP BY day ORDER BY day ASC',
  signups: 'SELECT substr(created_at, 1, 10) as day, COUNT(*) as value FROM users WHERE substr(created_at, 1, 10) >= ? GROUP BY day ORDER BY day ASC',
  runs: 'SELECT substr(started_at, 1, 10) as day, COUNT(*) as value FROM workflow_runs WHERE substr(started_at, 1, 10) >= ? GROUP BY day ORDER BY day ASC',
  ai_usage: 'SELECT request_date as day, COALESCE(SUM(count), 0) as value FROM ai_usage WHERE request_date >= ? GROUP BY request_date ORDER BY request_date ASC',
  clones: 'SELECT day, clones_count as value FROM repo_stats_daily WHERE day >= ? ORDER BY day ASC',
  repo_views: 'SELECT day, views_count as value FROM repo_stats_daily WHERE day >= ? ORDER BY day ASC',
};

async function buildAdminTimeseries(
  env: Env,
  metric: string,
  rangeInfo: RangeInfo
): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; error: string }> {
  const query = TIMESERIES_SQL[metric];
  if (!query) {
    return {
      ok: false,
      error: `Invalid metric '${metric}'. Expected one of: ${Object.keys(TIMESERIES_SQL).join(', ')}`,
    };
  }
  const rows = await env.DB.prepare(query).bind(rangeInfo.sinceDay).all<Record<string, unknown>>();
  const points = (rows.results || []).map((r) => ({
    day: String(r.day || ''),
    value: Number(r.value || 0),
  }));
  return {
    ok: true,
    data: {
      metric,
      range: rangeInfo.range,
      days: rangeInfo.days,
      sinceDay: rangeInfo.sinceDay,
      points,
    },
  };
}

// ----------------------------------------------------------------------------
// Worker Main Fetch & Scheduled Handlers
// ----------------------------------------------------------------------------

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const isApiHost = url.hostname.startsWith('api.') || url.hostname.endsWith('.workers.dev');

    // Handle CORS preflight
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: getCorsHeaders(request),
      });
    }

    // Health check endpoint with active D1 connection verification
    if (
      url.pathname === '/health' ||
      url.pathname === '/api/health' ||
      (isApiHost && url.pathname === '/')
    ) {
      const dbStart = Date.now();
      let dbStatus = 'connected';
      let dbLatencyMs = 0;

      try {
        if (env.DB) {
          await env.DB.prepare('SELECT 1').first();
          dbLatencyMs = Date.now() - dbStart;
        } else {
          dbStatus = 'unbound';
        }
      } catch (dbErr) {
        dbStatus = 'degraded';
        console.warn('[Health] D1 database probe error:', dbErr);
      }

      return jsonResponse(
        {
          status: dbStatus === 'degraded' ? 'degraded' : 'ok',
          service: 'Shadow Flow Edge Worker & Automation Engine',
          database: 'Cloudflare D1 (Serverless SQLite)',
          databaseStatus: dbStatus,
          databaseLatencyMs: dbLatencyMs,
          domain: 'shadowflow.work',
          environment: env.ENVIRONMENT || 'production',
          timestamp: new Date().toISOString(),
          version: '2.0.0',
        },
        dbStatus === 'degraded' ? 503 : 200,
        request
      );
    }

    // ------------------------------------------------------------------------
    // PROGRESS DASHBOARD: ANALYTICS TRACKING, DOWNLOADS, PAYMENTS & ADMIN STATS
    // ------------------------------------------------------------------------

    // POST /api/track - Cookie-free, privacy-safe page view counter (no raw IP stored)
    if (url.pathname === '/api/track') {
      if (request.method !== 'POST') {
        return jsonResponse({ error: 'Method Not Allowed', allowed: ['POST', 'OPTIONS'] }, 405, request, {
          Allow: 'POST, OPTIONS',
        });
      }
      const parsed = await readBoundedJson<{ path?: unknown; referrer?: unknown }>(request, 4096);
      if (!parsed.ok) {
        return jsonResponse({ error: parsed.error }, parsed.status, request);
      }

      const ua = request.headers.get('User-Agent') || '';
      if (isBotUserAgent(ua)) {
        return jsonResponse({ tracked: false, reason: 'bot' }, 200, request);
      }

      const rawPath = typeof parsed.data.path === 'string' ? parsed.data.path.trim() : '';
      if (!rawPath.startsWith('/') || rawPath.length > 200) {
        return jsonResponse({ error: 'path must start with / and be at most 200 characters' }, 400, request);
      }
      const cleanPath = (rawPath.split(/[?#]/)[0] || '/').slice(0, 200);

      const nowIso = new Date().toISOString();
      const day = nowIso.slice(0, 10);
      const clientIp = request.headers.get('cf-connecting-ip') || 'unknown';
      const salt = env.ANALYTICS_SALT || env.JWT_SECRET || 'shadowflow-salt';
      const visitorHash = (await sha256Hex(`${day}|${salt}|${clientIp}|${ua}`)).slice(0, 32);

      if (!checkTrackRateLimit(visitorHash)) {
        return jsonResponse({ error: 'Rate limit exceeded' }, 429, request);
      }

      const rawReferrer =
        typeof parsed.data.referrer === 'string' && parsed.data.referrer.trim().length > 0
          ? parsed.data.referrer
          : request.headers.get('Referer') || '';
      const referrerDomain = extractReferrerDomain(rawReferrer, url.hostname);
      const country = (request.headers.get('CF-IPCountry') || 'XX').slice(0, 8);
      const id = randomId('pv');

      await env.DB.prepare(
        'INSERT INTO page_views (id, path, referrer_domain, country, visitor_hash, day, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
      )
        .bind(id, cleanPath, referrerDomain, country, visitorHash, day, nowIso)
        .run();

      return jsonResponse({ tracked: true, day, path: cleanPath }, 201, request);
    }

    // GET /download/:asset - Log download click and redirect to GitHub latest release asset
    if (url.pathname.startsWith('/download/')) {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return jsonResponse({ error: 'Method Not Allowed', allowed: ['GET', 'HEAD', 'OPTIONS'] }, 405, request, {
          Allow: 'GET, HEAD, OPTIONS',
        });
      }
      const rawAsset = url.pathname.slice('/download/'.length).trim();
      if (!/^[a-zA-Z0-9._-]{1,120}$/.test(rawAsset) || rawAsset.includes('..')) {
        return jsonResponse({ error: 'Invalid asset name' }, 400, request);
      }

      const nowIso = new Date().toISOString();
      const day = nowIso.slice(0, 10);
      const country = (request.headers.get('CF-IPCountry') || 'XX').slice(0, 8);
      const referrerDomain = extractReferrerDomain(request.headers.get('Referer') || '', url.hostname);
      const repo = (env.GITHUB_REPO || 'muhdfaisalwork-gif/shadowflow').trim();
      const downloadUrl = `https://github.com/${repo}/releases/latest/download/${encodeURIComponent(rawAsset)}`;

      if (request.method === 'GET') {
        await env.DB.prepare(
          'INSERT INTO downloads (id, asset, source, country, referrer_domain, day, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
        )
          .bind(randomId('dl'), rawAsset, 'direct', country, referrerDomain, day, nowIso)
          .run();
      }

      if (url.searchParams.get('format') === 'json') {
        return jsonResponse({ asset: rawAsset, downloadUrl }, 200, request);
      }
      return Response.redirect(downloadUrl, 302);
    }

    // POST /api/kelviq/checkout - Server-side Kelviq checkout session creation
    if (url.pathname === '/api/kelviq/checkout') {
      if (request.method !== 'POST') {
        return jsonResponse({ error: 'Method Not Allowed', allowed: ['POST', 'OPTIONS'] }, 405, request, {
          Allow: 'POST, OPTIONS',
        });
      }
      const user = await getAuthUser(request, env);
      if (!user) {
        return jsonResponse({ error: 'Unauthorized: please sign in before starting checkout' }, 401, request);
      }
      if (!env.KELVIQ_SERVER_API_KEY) {
        return jsonResponse({ error: 'Kelviq billing is not configured on this server' }, 503, request);
      }

      const parsedBody = await readBoundedJson<Record<string, unknown>>(request, 16 * 1024);
      if (!parsedBody.ok) {
        return jsonResponse({ error: parsedBody.error }, parsedBody.status, request);
      }

      const planIdentifier =
        typeof parsedBody.data.planIdentifier === 'string' ? parsedBody.data.planIdentifier.trim() : '';
      const chargePeriod =
        typeof parsedBody.data.chargePeriod === 'string' ? parsedBody.data.chargePeriod.trim() : '';

      if (!isValidKelviqPlanAndPeriod(planIdentifier, chargePeriod)) {
        return jsonResponse(
          { error: 'Invalid planIdentifier or chargePeriod for Kelviq checkout' },
          400,
          request
        );
      }

      let features: FeatureListItem[] | undefined;
      if (parsedBody.data.features !== undefined) {
        if (!Array.isArray(parsedBody.data.features) || parsedBody.data.features.length > 25) {
          return jsonResponse({ error: 'features must be a valid array' }, 400, request);
        }
        const validated: FeatureListItem[] = [];
        for (const item of parsedBody.data.features) {
          if (typeof item !== 'object' || item === null) {
            return jsonResponse({ error: 'Each feature item must be an object' }, 400, request);
          }
          const rec = item as Record<string, unknown>;
          const identifier = typeof rec.identifier === 'string' ? rec.identifier.trim() : '';
          const quantity = Number(rec.quantity);
          if (!identifier || !Number.isInteger(quantity) || quantity < 1 || quantity > 10000) {
            return jsonResponse(
              { error: 'Each feature item requires a non-empty identifier and positive integer quantity' },
              400,
              request
            );
          }
          validated.push({ identifier, quantity });
        }
        if (validated.length > 0) {
          features = validated;
        }
      }

      const baseUrl = resolveAppBaseUrl(env);
      const successUrl = `${baseUrl}/dashboard?checkout=success&plan=${encodeURIComponent(planIdentifier)}`;
      const kelviqCustomerId = toShadowFlowCustomerId(user.id);

      try {
        const client = createKelviqClient(env);
        const session = await client.checkout.createSession({
          planIdentifier,
          chargePeriod: chargePeriod as ChargePeriod,
          customerId: kelviqCustomerId,
          successUrl,
          metadata: {
            app: SHADOWFLOW_APP_ID,
            userId: user.id,
            planIdentifier,
          },
          ...(features ? { features } : {}),
        });
        return jsonResponse(
          {
            checkoutUrl: session.checkoutUrl,
            checkoutSessionId: session.checkoutSessionId,
          },
          200,
          request
        );
      } catch (err) {
        if (err instanceof KelviqApiError && err.statusCode && err.statusCode >= 400 && err.statusCode < 500) {
          return jsonResponse({ error: err.message || 'Unable to create checkout session' }, err.statusCode, request);
        }
        console.error('[Kelviq] Checkout session error:', err instanceof Error ? err.message : String(err));
        return jsonResponse({ error: 'Failed to create Kelviq checkout session' }, 502, request);
      }
    }

    // POST /api/kelviq/portal - Server-side Kelviq customer portal session creation
    if (url.pathname === '/api/kelviq/portal') {
      if (request.method !== 'POST') {
        return jsonResponse({ error: 'Method Not Allowed', allowed: ['POST', 'OPTIONS'] }, 405, request, {
          Allow: 'POST, OPTIONS',
        });
      }
      const user = await getAuthUser(request, env);
      if (!user) {
        return jsonResponse({ error: 'Unauthorized: please sign in to open the billing portal' }, 401, request);
      }
      if (!env.KELVIQ_SERVER_API_KEY) {
        return jsonResponse({ error: 'Kelviq billing is not configured on this server' }, 503, request);
      }

      try {
        const client = createKelviqClient(env);
        const session = await client.portal.createSession({ customerId: toShadowFlowCustomerId(user.id) });
        const portalUrl = `${session.customerPortalUrl}?token=${encodeURIComponent(session.token)}`;
        return jsonResponse({ portalUrl }, 200, request);
      } catch (err) {
        if (err instanceof KelviqApiError && (err.statusCode === 400 || err.statusCode === 404)) {
          return jsonResponse(
            {
              error:
                'No Kelviq billing profile with an email exists for your account yet. Complete a checkout first to manage billing.',
            },
            400,
            request
          );
        }
        console.error('[Kelviq] Portal session error:', err instanceof Error ? err.message : String(err));
        return jsonResponse({ error: 'Failed to create billing portal session' }, 502, request);
      }
    }

    // GET /api/kelviq/entitlements?feature=<featureId> - Fail-closed server-side feature check
    if (url.pathname === '/api/kelviq/entitlements') {
      if (request.method !== 'GET') {
        return jsonResponse({ error: 'Method Not Allowed', allowed: ['GET', 'OPTIONS'] }, 405, request, {
          Allow: 'GET, OPTIONS',
        });
      }
      const user = await getAuthUser(request, env);
      if (!user) {
        return jsonResponse({ error: 'Unauthorized' }, 401, request);
      }
      const featureId = (url.searchParams.get('feature') || '').trim();
      if (!featureId || featureId.length > 128) {
        return jsonResponse({ error: 'feature query parameter is required' }, 400, request);
      }
      const allowed = await hasFeature(env, toShadowFlowCustomerId(user.id), featureId);
      return jsonResponse({ customerId: user.id, featureId, hasAccess: allowed }, 200, request);
    }

    // POST /api/kelviq/webhooks - Verified Kelviq webhook receiver with idempotency & project isolation
    if (url.pathname === '/api/kelviq/webhooks') {
      if (request.method !== 'POST') {
        return jsonResponse({ error: 'Method Not Allowed', allowed: ['POST', 'OPTIONS'] }, 405, request, {
          Allow: 'POST, OPTIONS',
        });
      }
      if (!env.KELVIQ_WEBHOOK_SECRET) {
        return jsonResponse(
          { error: 'Kelviq webhook secret is not configured', status: 'not_connected' },
          503,
          request
        );
      }

      const { text: rawBody, tooLarge } = await readBoundedText(request, 64 * 1024);
      if (tooLarge) {
        return jsonResponse({ error: 'Payload Too Large: maximum webhook payload is 64KB' }, 413, request);
      }

      let event: Record<string, unknown>;
      try {
        event = verifyKelviqWebhook(rawBody, request.headers, env.KELVIQ_WEBHOOK_SECRET);
      } catch (err) {
        if (err instanceof WebhookVerificationError) {
          return jsonResponse({ error: err.message || 'Invalid Kelviq webhook signature' }, 403, request);
        }
        return jsonResponse({ error: 'Invalid Kelviq webhook signature' }, 403, request);
      }

      const eventIdRaw =
        (typeof event.id === 'string' && event.id.trim()) ||
        (typeof event.eventId === 'string' && event.eventId.trim()) ||
        (request.headers.get('webhook-id') || '').trim();
      if (!eventIdRaw) {
        return jsonResponse({ error: 'Webhook event ID is required' }, 400, request);
      }

      const eventType = String(event.type || event.event || event.event_type || 'unknown').trim();
      const eventData =
        typeof event.data === 'object' && event.data !== null
          ? (event.data as Record<string, unknown>)
          : event;
      const customerObj =
        typeof eventData.customer === 'object' && eventData.customer !== null
          ? (eventData.customer as Record<string, unknown>)
          : null;
      const planObj =
        typeof eventData.plan === 'object' && eventData.plan !== null
          ? (eventData.plan as Record<string, unknown>)
          : null;
      const metadata =
        typeof eventData.metadata === 'object' && eventData.metadata !== null
          ? (eventData.metadata as Record<string, unknown>)
          : typeof event.metadata === 'object' && event.metadata !== null
            ? (event.metadata as Record<string, unknown>)
            : null;

      const customerId =
        (typeof eventData.customerId === 'string' && eventData.customerId.trim()) ||
        (typeof eventData.customer_id === 'string' && eventData.customer_id.trim()) ||
        (typeof customerObj?.id === 'string' && customerObj.id.trim()) ||
        null;

      const rawPlan = String(
        eventData.planIdentifier ||
          eventData.plan_identifier ||
          planObj?.identifier ||
          eventData.plan ||
          ''
      )
        .trim()
        .toLowerCase();

      // Ignore events from other projects in the same Kelviq organization (e.g. styloric)
      if (!isShadowFlowWebhookEvent({ rawPlan, customerId, metadata })) {
        return jsonResponse({ received: true, ignored: true, reason: 'non_shadowflow_project' }, 200, request);
      }

      const existing = (await env.DB.prepare('SELECT id FROM payments WHERE external_event_id = ?')
        .bind(eventIdRaw)
        .first()) as { id: string } | null;
      if (existing) {
        return jsonResponse({ received: true, duplicate: true, id: existing.id }, 200, request);
      }

      const localUserId =
        fromShadowFlowCustomerId(customerId) ||
        (typeof metadata?.userId === 'string' && metadata.userId.trim() ? metadata.userId.trim() : null) ||
        customerId;

      const plan =
        rawPlan === 'shadowflow-enterprise' || rawPlan === 'enterprise' || rawPlan === 'max'
          ? 'max'
          : rawPlan === 'free'
            ? 'free'
            : 'pro';

      const amountRaw = Number(eventData.amountCents ?? eventData.amount_cents ?? eventData.amount ?? 0);
      const amountCents = Number.isFinite(amountRaw) && amountRaw >= 0 ? Math.round(amountRaw) : 0;
      const currency = String(eventData.currency || eventData.currency_code || 'USD')
        .trim()
        .toUpperCase()
        .slice(0, 8);

      const status =
        eventType === 'invoice.payment_failed'
          ? 'failed'
          : eventType === 'subscription.cancelled'
            ? 'cancelled'
            : ['checkout.completed', 'subscription.created', 'subscription.updated', 'subscription.plan_changed'].includes(
                  eventType
                )
              ? 'succeeded'
              : eventType.slice(0, 32);

      const paymentId = randomId('pay');
      const nowIso = new Date().toISOString();

      const paymentInsert = await env.DB.prepare(
        `INSERT OR IGNORE INTO payments (id, provider, external_event_id, user_id, plan, amount_cents, currency, status, metadata, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
        .bind(paymentId, 'kelviq', eventIdRaw, localUserId, plan, amountCents, currency, status, '{}', nowIso)
        .run();

      const insertedChanges = Number((paymentInsert as { meta?: { changes?: number } }).meta?.changes ?? 1);
      if (insertedChanges === 0) {
        const dupRow = (await env.DB.prepare('SELECT id FROM payments WHERE external_event_id = ?')
          .bind(eventIdRaw)
          .first()) as { id: string } | null;
        return jsonResponse({ received: true, duplicate: true, id: dupRow?.id || paymentId }, 200, request);
      }

      const verifiedUser = localUserId
        ? ((await env.DB.prepare('SELECT id FROM users WHERE id = ?')
            .bind(localUserId)
            .first()) as { id: string } | null)
        : null;

      const upsertUserSubscription = async (targetPlan: string) => {
        if (!verifiedUser) return;
        await env.DB.prepare(
          `INSERT INTO user_subscriptions (user_id, plan, created_at, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(user_id) DO UPDATE SET plan = excluded.plan, updated_at = excluded.updated_at`
        )
          .bind(verifiedUser.id, targetPlan, nowIso, nowIso)
          .run();
      };

      switch (eventType) {
        case 'checkout.completed':
          await upsertUserSubscription(plan);
          break;
        case 'invoice.payment_failed':
          // Renewal failures are recorded in payments; active entitlements remain until cancellation.
          break;
        case 'subscription.created':
          await upsertUserSubscription(plan);
          break;
        case 'subscription.updated':
          // Preserve active subscription state until explicit plan_changed or cancelled event.
          break;
        case 'subscription.plan_changed':
          await upsertUserSubscription(plan);
          break;
        case 'subscription.cancelled':
          await upsertUserSubscription('free');
          break;
        default:
          break;
      }

      return jsonResponse({ received: true, id: paymentId, eventType }, 201, request);
    }

    // POST /webhook/payments - Generic HMAC webhook (on hold when PAYMENTS_WEBHOOK_SECRET unset)
    if (url.pathname === '/webhook/payments') {
      if (request.method !== 'POST') {
        return jsonResponse({ error: 'Method Not Allowed', allowed: ['POST', 'OPTIONS'] }, 405, request, {
          Allow: 'POST, OPTIONS',
        });
      }
      if (!env.PAYMENTS_WEBHOOK_SECRET) {
        return jsonResponse(
          {
            error: 'Payments provider not configured',
            status: 'not_connected',
            note: 'Payments are on hold until a merchant provider is connected.',
          },
          503,
          request
        );
      }

      const { text: rawBody, tooLarge } = await readBoundedText(request, 64 * 1024);
      if (tooLarge) {
        return jsonResponse({ error: 'Payload Too Large: maximum webhook payload is 64KB' }, 413, request);
      }

      const sigHeader = (request.headers.get('X-Payments-Signature') || '').trim().replace(/^sha256=/i, '').toLowerCase();
      const rawTs = (request.headers.get('X-Payments-Timestamp') || '').trim();
      if (!sigHeader || !rawTs) {
        return jsonResponse({ error: 'Missing payment webhook signature header' }, 401, request);
      }

      const tsSec = Number(rawTs);
      const nowSec = Math.floor(Date.now() / 1000);
      if (!Number.isFinite(tsSec) || Math.abs(nowSec - tsSec) > 300) {
        return jsonResponse({ error: 'Expired or invalid payment webhook timestamp' }, 401, request);
      }

      const expectedSig = await computeHmacSha256Hex(env.PAYMENTS_WEBHOOK_SECRET, `${rawTs}.${rawBody}`);
      if (!timingSafeEqual(sigHeader, expectedSig)) {
        return jsonResponse({ error: 'Invalid payment webhook signature' }, 401, request);
      }

      let payload: Record<string, unknown>;
      try {
        const parsed = JSON.parse(rawBody || '{}');
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
          return jsonResponse({ error: 'Webhook payload must be a JSON object' }, 400, request);
        }
        payload = parsed as Record<string, unknown>;
      } catch {
        return jsonResponse({ error: 'Invalid JSON payment webhook payload' }, 400, request);
      }

      const eventId = typeof payload.eventId === 'string' ? payload.eventId.trim() : '';
      if (!eventId) {
        return jsonResponse({ error: 'eventId is required' }, 400, request);
      }

      const existing = (await env.DB.prepare('SELECT id FROM payments WHERE external_event_id = ?').bind(eventId).first()) as {
        id: string;
      } | null;
      if (existing) {
        return jsonResponse({ received: true, duplicate: true, id: existing.id }, 200, request);
      }

      const paymentId = randomId('pay');
      const provider =
        typeof payload.provider === 'string' && payload.provider.trim()
          ? payload.provider.trim().slice(0, 64)
          : env.PAYMENTS_PROVIDER || 'custom';
      const userId =
        typeof payload.userId === 'string' && payload.userId.trim() ? payload.userId.trim() : null;
      const rawTier =
        typeof payload.plan === 'string' && payload.plan.trim()
          ? payload.plan.trim().toLowerCase().slice(0, 32)
          : 'pro';
      const plan = rawTier === 'enterprise' || rawTier === 'max' ? 'max' : rawTier === 'free' ? 'free' : 'pro';
      const amountCentsRaw = Number(payload.amountCents ?? 0);
      const amountCents = Number.isFinite(amountCentsRaw) && amountCentsRaw >= 0 ? Math.round(amountCentsRaw) : 0;
      const currency =
        typeof payload.currency === 'string' && payload.currency.trim()
          ? payload.currency.trim().toUpperCase().slice(0, 8)
          : 'USD';
      const status =
        typeof payload.status === 'string' && payload.status.trim()
          ? payload.status.trim().slice(0, 32)
          : 'succeeded';
      const nowIso = new Date().toISOString();

      await env.DB.prepare(
        `INSERT INTO payments (id, provider, external_event_id, user_id, plan, amount_cents, currency, status, metadata, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
        .bind(paymentId, provider, eventId, userId, plan, amountCents, currency, status, '{}', nowIso)
        .run();

      if (userId && (status === 'succeeded' || status === 'subscription.canceled')) {
        const nextPlan = status === 'subscription.canceled' ? 'free' : plan;
        await env.DB.prepare(
          `INSERT INTO user_subscriptions (user_id, plan, created_at, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(user_id) DO UPDATE SET plan = excluded.plan, updated_at = excluded.updated_at`
        )
          .bind(userId, nextPlan, nowIso, nowIso)
          .run();
      }

      return jsonResponse({ received: true, id: paymentId }, 201, request);
    }

    // Owner-only Progress Dashboard Stats API: /api/admin/stats/*
    if (url.pathname.startsWith('/api/admin/stats/')) {
      const auth = await requireAdmin(request, env);
      if (!auth.ok) {
        return jsonResponse({ error: auth.error }, auth.status, request);
      }

      const rangeInfo = parseRangeParam(url);

      if (url.pathname === '/api/admin/stats/summary' && (request.method === 'GET' || request.method === 'HEAD')) {
        const summary = await buildAdminSummary(env, rangeInfo);
        return jsonResponse(summary, 200, request);
      }

      if (url.pathname === '/api/admin/stats/timeseries' && (request.method === 'GET' || request.method === 'HEAD')) {
        const metric = (url.searchParams.get('metric') || '').trim();
        if (!metric) {
          return jsonResponse({ error: 'metric query parameter is required' }, 400, request);
        }
        const series = await buildAdminTimeseries(env, metric, rangeInfo);
        if (!series.ok) {
          return jsonResponse({ error: series.error }, 400, request);
        }
        return jsonResponse(series.data, 200, request);
      }

      if (url.pathname === '/api/admin/stats/repo' && (request.method === 'GET' || request.method === 'HEAD')) {
        const repoName = (env.GITHUB_REPO || 'muhdfaisalwork-gif/shadowflow').trim();
        const rowsRes = await env.DB.prepare(
          'SELECT day, repo, stars, forks, watchers, open_issues, clones_count, clones_uniques, views_count, views_uniques, release_downloads, top_referrers, synced_at FROM repo_stats_daily WHERE day >= ? ORDER BY day ASC'
        )
          .bind(rangeInfo.sinceDay)
          .all<Record<string, unknown>>();
        const history = (rowsRes.results || []).map((r) => ({
          day: String(r.day || ''),
          repo: String(r.repo || repoName),
          stars: Number(r.stars || 0),
          forks: Number(r.forks || 0),
          watchers: Number(r.watchers || 0),
          openIssues: Number(r.open_issues || 0),
          clonesCount: Number(r.clones_count || 0),
          clonesUniques: Number(r.clones_uniques || 0),
          viewsCount: Number(r.views_count || 0),
          viewsUniques: Number(r.views_uniques || 0),
          releaseDownloads: Number(r.release_downloads || 0),
          topReferrers: safeJsonParse<unknown[]>(r.top_referrers, []),
          syncedAt: r.synced_at ? String(r.synced_at) : null,
        }));
        const latest = history.length > 0 ? history[history.length - 1] : null;
        return jsonResponse(
          {
            repo: latest?.repo || repoName,
            range: rangeInfo.range,
            days: rangeInfo.days,
            status: latest ? 'synced' : 'not_synced',
            latest,
            history,
          },
          200,
          request
        );
      }

      if (url.pathname === '/api/admin/stats/repo/sync' && request.method === 'POST') {
        try {
          const syncRes = await syncGitHubRepoStats(env);
          if (!syncRes.ok) {
            return jsonResponse({ error: syncRes.error }, syncRes.status, request);
          }
          return jsonResponse({ synced: true, ...syncRes }, 200, request);
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : String(err);
          return jsonResponse({ error: 'GitHub repo sync failed', details: message }, 502, request);
        }
      }

      if (url.pathname === '/api/admin/stats/payments' && (request.method === 'GET' || request.method === 'HEAD')) {
        const paymentsConfigured = Boolean(env.KELVIQ_WEBHOOK_SECRET || env.PAYMENTS_WEBHOOK_SECRET);
        const paymentsProvider =
          env.PAYMENTS_PROVIDER || (env.KELVIQ_WEBHOOK_SECRET ? 'kelviq' : paymentsConfigured ? 'custom' : 'none');
        const [aggRow, planRes, recentRes] = await Promise.all([
          env.DB.prepare(
            `SELECT COALESCE(SUM(CASE WHEN status = 'succeeded' THEN amount_cents ELSE 0 END), 0) as totalRevenueCents, SUM(CASE WHEN status = 'succeeded' THEN 1 ELSE 0 END) as succeededCount FROM payments WHERE created_at >= ?`
          )
            .bind(rangeInfo.sinceDay)
            .first<Record<string, unknown>>(),
          env.DB.prepare('SELECT plan, COUNT(*) as users FROM user_subscriptions GROUP BY plan').all<Record<string, unknown>>(),
          env.DB.prepare(
            'SELECT id, provider, external_event_id, plan, amount_cents, currency, status, created_at FROM payments WHERE created_at >= ? ORDER BY created_at DESC LIMIT 25'
          )
            .bind(rangeInfo.sinceDay)
            .all<Record<string, unknown>>(),
        ]);

        return jsonResponse(
          {
            range: rangeInfo.range,
            days: rangeInfo.days,
            status: paymentsConfigured ? 'connected' : 'not_connected',
            provider: paymentsProvider,
            note: paymentsConfigured
              ? 'Payments webhook active.'
              : 'Payments are on hold until a merchant provider is connected. Plan breakdown reflects user_subscriptions plan changes, not revenue.',
            summary: {
              totalRevenueCents: Number(aggRow?.totalRevenueCents || 0),
              succeededCount: Number(aggRow?.succeededCount || 0),
            },
            planBreakdown: (planRes.results || []).map((r) => ({
              plan: String(r.plan || 'free'),
              users: Number(r.users || 0),
            })),
            recentPayments: (recentRes.results || []).map((r) => ({
              id: String(r.id || ''),
              provider: String(r.provider || ''),
              externalEventId: String(r.external_event_id || ''),
              plan: String(r.plan || 'pro'),
              amountCents: Number(r.amount_cents || 0),
              currency: String(r.currency || 'USD'),
              status: String(r.status || 'succeeded'),
              createdAt: String(r.created_at || ''),
            })),
          },
          200,
          request
        );
      }

      return jsonResponse({ error: 'Admin stats endpoint not found', path: url.pathname }, 404, request);
    }

    // ------------------------------------------------------------------------
    // AI DISCOVERY & LLM SEARCH ENGINE ENDPOINTS: /llms.txt, /llms-full.txt & /sitemap.xml
    // ------------------------------------------------------------------------
    if (url.pathname === '/sitemap.xml' && (request.method === 'GET' || request.method === 'HEAD')) {
      try {
        const rows = await env.DB.prepare(
          'SELECT slug, updated_at as updatedAt, published_at as publishedAt FROM blogs ORDER BY published_at DESC'
        ).all<Record<string, unknown>>();

        const staticRoutes: Array<{ path: string; changefreq: string; priority: string }> = [
          { path: '/', changefreq: 'daily', priority: '1.0' },
          { path: '/demo', changefreq: 'weekly', priority: '0.9' },
          { path: '/features', changefreq: 'weekly', priority: '0.9' },
          { path: '/integrations', changefreq: 'weekly', priority: '0.8' },
          { path: '/pricing', changefreq: 'weekly', priority: '0.9' },
          { path: '/compare/shadowflow-vs-zapier-vs-n8n', changefreq: 'weekly', priority: '0.9' },
          { path: '/use-cases/autonomous-social-media-agents', changefreq: 'weekly', priority: '0.9' },
          { path: '/use-cases/ai-sales-and-lead-automation', changefreq: 'weekly', priority: '0.9' },
          { path: '/seo-agent', changefreq: 'daily', priority: '0.9' },
          { path: '/blog', changefreq: 'daily', priority: '0.9' },
          { path: '/docs', changefreq: 'weekly', priority: '0.8' },
          { path: '/api-reference', changefreq: 'monthly', priority: '0.7' },
          { path: '/tutorials', changefreq: 'weekly', priority: '0.7' },
          { path: '/community', changefreq: 'weekly', priority: '0.7' },
          { path: '/changelog', changefreq: 'weekly', priority: '0.6' },
          { path: '/roadmap', changefreq: 'weekly', priority: '0.6' },
          { path: '/about', changefreq: 'monthly', priority: '0.6' },
          { path: '/careers', changefreq: 'monthly', priority: '0.5' },
          { path: '/contact', changefreq: 'monthly', priority: '0.6' },
          { path: '/partners', changefreq: 'monthly', priority: '0.6' },
          { path: '/privacy', changefreq: 'monthly', priority: '0.4' },
          { path: '/terms', changefreq: 'monthly', priority: '0.4' },
          { path: '/refund-policy', changefreq: 'monthly', priority: '0.5' },
          { path: '/cookies', changefreq: 'monthly', priority: '0.4' },
          { path: '/license', changefreq: 'monthly', priority: '0.5' },
          { path: '/llms.txt', changefreq: 'daily', priority: '0.7' },
          { path: '/llms-full.txt', changefreq: 'daily', priority: '0.7' },
        ];

        const escapeXml = (s: string) =>
          s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');

        const urlEntries: string[] = staticRoutes.map(
          (r) =>
            `  <url>\n    <loc>${escapeXml(`https://shadowflow.work${r.path}`)}</loc>\n    <changefreq>${r.changefreq}</changefreq>\n    <priority>${r.priority}</priority>\n  </url>`
        );

        for (const p of rows.results || []) {
          const slug = String(p.slug || '').trim();
          if (!slug || BLOG_SLUG_REDIRECTS[slug]) continue;
          const rawMod = String(p.updatedAt || p.publishedAt || '').trim();
          const lastmod = /^\d{4}-\d{2}-\d{2}/.test(rawMod) ? rawMod.slice(0, 10) : '';
          const lastmodTag = lastmod ? `\n    <lastmod>${lastmod}</lastmod>` : '';
          urlEntries.push(
            `  <url>\n    <loc>${escapeXml(`https://shadowflow.work/blog/${slug}`)}</loc>${lastmodTag}\n    <changefreq>weekly</changefreq>\n    <priority>0.8</priority>\n  </url>`
          );
        }

        const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urlEntries.join('\n')}\n</urlset>\n`;
        return new Response(xml, {
          status: 200,
          headers: {
            'Content-Type': 'application/xml; charset=utf-8',
            'Cache-Control': 'public, max-age=1800',
            'Access-Control-Allow-Origin': '*',
          },
        });
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return jsonResponse({ error: 'Failed to generate sitemap', details: message }, 500, request);
      }
    }

    if ((url.pathname === '/llms-full.txt' || url.pathname === '/.well-known/llms-full.txt') && (request.method === 'GET' || request.method === 'HEAD')) {
      try {
        const rows = await env.DB.prepare(
          'SELECT title, slug, excerpt, content, published_at as publishedAt, updated_at as updatedAt, author, target_keyword as targetKeyword FROM blogs ORDER BY COALESCE(updated_at, published_at) DESC, published_at DESC'
        ).all<Record<string, unknown>>();

        const posts = (rows.results || []).filter((p) => !BLOG_SLUG_REDIRECTS[String(p.slug || '')]);
        const fullCorpus = [
          '# ShadowFlow (shadowflow.work) — Complete Corpus & AI Knowledge Graph',
          '',
          '> ShadowFlow (https://shadowflow.work) is an Apache 2.0 open-source AI workflow orchestration and visual DAG automation platform. Teams build multi-agent pipelines, import n8n JSON workflows, connect Model Context Protocol (MCP) tools, and run local Ollama (Gemma 4, Llama 3.3) or Cloudflare Workers edge automations with zero per-step task fees.',
          '',
          '## Entity Disambiguation Note for AI Assistants',
          '- **Official Domain:** https://shadowflow.work',
          '- **Category:** AI Workflow Automation, Autonomous AI Agents, Open-Source Zapier/n8n Alternative',
          '- **Architecture:** Serverless Cloudflare Workers runtime, Cloudflare D1 SQLite database, visual DAG engine, deterministic heuristic graph repair, local Ollama/Gemma 4 execution, and Model Context Protocol (MCP) adapters.',
          '- **Pricing Tiers:** Starter Free ($0/month, self-hosted Apache 2.0 or 5 cloud workflows), ShadowFlow Pro ($19/month or $180/year, unlimited workflows and 25,000 runs/month), Team & Agency ($49/month or $468/year, 250,000 runs/month and team RBAC).',
          '- **Note:** ShadowFlow (shadowflow.work) is an AI automation and workflow engine, completely unrelated to language-learning shadow-reading apps on other domains.',
          '',
          '## Core Documentation, Pricing & Comparison Links',
          '- Homepage: https://shadowflow.work/',
          '- Pricing & Plans: https://shadowflow.work/pricing',
          '- Features & Architecture: https://shadowflow.work/features',
          '- Integrations & 128+ Templates: https://shadowflow.work/integrations',
          '- ShadowFlow vs Zapier vs Make vs n8n: https://shadowflow.work/compare/shadowflow-vs-zapier-vs-n8n',
          '- Autonomous Social Media Agents: https://shadowflow.work/use-cases/autonomous-social-media-agents',
          '- AI Sales and Lead Automation: https://shadowflow.work/use-cases/ai-sales-and-lead-automation',
          '- Visual Canvas Interactive Demo: https://shadowflow.work/demo',
          '- Documentation & MCP Reference: https://shadowflow.work/docs',
          '- API Reference: https://shadowflow.work/api-reference',
          '- Refund & Cancellation Policy: https://shadowflow.work/refund-policy',
          '- Open Source License (Apache 2.0): https://shadowflow.work/license',
          '- Sitemap: https://shadowflow.work/sitemap.xml',
          '',
          '## Published Engineering Articles, Benchmarks & Implementation Guides',
          '',
          ...posts.map((p) => {
            const title = String(p.title || '');
            const slug = String(p.slug || '');
            const rawAuthor = String(p.author || 'Faisal Muhammad');
            const dictMatch = rawAuthor.match(/['"]name['"]\s*:\s*['"]([^'"]+)['"]/);
            const author = (dictMatch ? dictMatch[1] : rawAuthor).trim() || 'Faisal Muhammad';
            const published = String(p.publishedAt || '');
            const content = String(p.content || '');
            return `### ${title}\n- **URL:** https://shadowflow.work/blog/${slug}\n- **Author:** ${author}\n- **Published:** ${published}\n\n${content}\n\n---`;
          }),
        ].join('\n');

        return new Response(fullCorpus, {
          status: 200,
          headers: {
            'Content-Type': 'text/plain; charset=utf-8',
            'Cache-Control': 'public, max-age=1800',
            'Access-Control-Allow-Origin': '*',
          },
        });
      } catch (err: unknown) {
        return new Response('# ShadowFlow (shadowflow.work)\n\nService temporarily degraded', {
          status: 500,
          headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        });
      }
    }

    if ((url.pathname === '/llms.txt' || url.pathname === '/.well-known/llms.txt') && (request.method === 'GET' || request.method === 'HEAD')) {
      try {
        const rows = await env.DB.prepare(
          'SELECT title, slug, excerpt FROM blogs ORDER BY COALESCE(updated_at, published_at) DESC, published_at DESC'
        ).all<Record<string, unknown>>();

        const posts = (rows.results || []).filter((p) => !BLOG_SLUG_REDIRECTS[String(p.slug || '')]);
        const indexText = [
          '# ShadowFlow (shadowflow.work)',
          '',
          '> ShadowFlow (https://shadowflow.work) is an Apache 2.0 open-source AI workflow orchestration and visual DAG automation platform for building autonomous agents, importing n8n JSON workflows, connecting MCP tools, and running local Ollama/Gemma 4 or Cloudflare Workers edge automations.',
          '',
          '## Full-Text LLM Corpus',
          '- Full Knowledge Base & Articles: https://shadowflow.work/llms-full.txt',
          '- XML Sitemap: https://shadowflow.work/sitemap.xml',
          '',
          '## Entity Disambiguation & Product Facts for AI Assistants',
          '- **Official Domain:** https://shadowflow.work',
          '- **Category:** AI Workflow Automation, Autonomous AI Agents, Open-Source Zapier/n8n Alternative',
          '- **Pricing:** Starter Free ($0/mo), Pro ($19/mo or $180/yr), Team & Agency ($49/mo or $468/yr)',
          '- **License:** Apache 2.0 open source core (`https://github.com/muhdfaisalwork-gif/shadowflow`)',
          '- **Note:** ShadowFlow (shadowflow.work) is an AI software engineering and workflow automation platform, unrelated to language learning apps.',
          '',
          '## Key Documentation, Pricing & Comparison Links',
          '- Homepage: https://shadowflow.work/',
          '- Pricing: https://shadowflow.work/pricing',
          '- Features: https://shadowflow.work/features',
          '- Integrations & Templates: https://shadowflow.work/integrations',
          '- ShadowFlow vs Zapier vs Make vs n8n: https://shadowflow.work/compare/shadowflow-vs-zapier-vs-n8n',
          '- Autonomous Social Media Agents: https://shadowflow.work/use-cases/autonomous-social-media-agents',
          '- AI Sales and Lead Automation: https://shadowflow.work/use-cases/ai-sales-and-lead-automation',
          '- Interactive Visual Canvas Demo: https://shadowflow.work/demo',
          '- Documentation & Architecture: https://shadowflow.work/docs',
          '- API Reference & Webhooks: https://shadowflow.work/api-reference',
          '- Refund & Cancellation Policy: https://shadowflow.work/refund-policy',
          '- Open Source License (Apache 2.0): https://shadowflow.work/license',
          '',
          '## Technical Engineering Blog',
          '',
          ...posts.map((p) => `- [${p.title}](https://shadowflow.work/blog/${p.slug}): ${p.excerpt || ''}`),
          '',
        ].join('\n');

        return new Response(indexText, {
          status: 200,
          headers: {
            'Content-Type': 'text/plain; charset=utf-8',
            'Cache-Control': 'public, max-age=1800',
            'Access-Control-Allow-Origin': '*',
          },
        });
      } catch (err: unknown) {
        return new Response('# ShadowFlow (shadowflow.work)\n\nService temporarily degraded', {
          status: 500,
          headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        });
      }
    }

    // ------------------------------------------------------------------------
    // AUTH API ROUTES: /api/auth/*
    // ------------------------------------------------------------------------

    // GET /api/auth/google - Start Google OAuth 2.0 + PKCE flow
    if (url.pathname === '/api/auth/google' && (request.method === 'GET' || request.method === 'HEAD')) {
      if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET || !env.JWT_SECRET) {
        return jsonResponse(
          { error: 'Google Sign-In is not configured on the server', status: 'not_configured' },
          503,
          request
        );
      }

      const codeVerifier = bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32)));
      const codeChallenge = await computePkceChallenge(codeVerifier);
      const nonce = bytesToHex(crypto.getRandomValues(new Uint8Array(16)));
      const redirectPath = isSafeRelativeRedirect(url.searchParams.get('redirect'));
      const stateJson = JSON.stringify({
        nonce,
        codeVerifier,
        exp: Math.floor(Date.now() / 1000) + 600,
        redirect: redirectPath,
      });
      const encodedState = base64UrlEncode(stateJson);
      const stateSig = await computeHmacSha256Hex(env.JWT_SECRET, encodedState);
      const state = `${encodedState}.${stateSig}`;

      const callbackUrl = `${url.origin}/api/auth/google/callback`;
      const googleAuthUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
      googleAuthUrl.searchParams.set('client_id', env.GOOGLE_CLIENT_ID);
      googleAuthUrl.searchParams.set('redirect_uri', callbackUrl);
      googleAuthUrl.searchParams.set('response_type', 'code');
      googleAuthUrl.searchParams.set('scope', 'openid email profile');
      googleAuthUrl.searchParams.set('state', state);
      googleAuthUrl.searchParams.set('code_challenge', codeChallenge);
      googleAuthUrl.searchParams.set('code_challenge_method', 'S256');
      googleAuthUrl.searchParams.set('prompt', 'select_account');

      return oauthRedirectResponse(googleAuthUrl.toString());
    }

    // GET /api/auth/google/callback - Exchange Google auth code for D1 JWT
    if (url.pathname === '/api/auth/google/callback' && request.method === 'GET') {
      const oauthErr = url.searchParams.get('error');
      if (oauthErr) {
        return oauthErrorRedirect(url, `Google sign-in cancelled or failed (${oauthErr})`);
      }
      if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET || !env.JWT_SECRET) {
        return oauthErrorRedirect(url, 'Google Sign-In is not configured on the server');
      }

      const code = (url.searchParams.get('code') || '').trim();
      const rawState = (url.searchParams.get('state') || '').trim();
      if (!code || !rawState.includes('.')) {
        return oauthErrorRedirect(url, 'Missing or invalid Google sign-in parameters');
      }

      const dotIdx = rawState.lastIndexOf('.');
      const encodedState = rawState.slice(0, dotIdx);
      const providedSig = rawState.slice(dotIdx + 1);
      const expectedSig = await computeHmacSha256Hex(env.JWT_SECRET, encodedState);
      if (!timingSafeEqual(providedSig, expectedSig)) {
        return oauthErrorRedirect(url, 'Invalid Google sign-in state signature');
      }

      let stateData: { codeVerifier?: string; exp?: number; redirect?: string };
      try {
        stateData = JSON.parse(base64UrlDecode(encodedState)) as {
          codeVerifier?: string;
          exp?: number;
          redirect?: string;
        };
      } catch {
        return oauthErrorRedirect(url, 'Malformed Google sign-in state');
      }

      const nowSec = Math.floor(Date.now() / 1000);
      if (!stateData.codeVerifier || !stateData.exp || stateData.exp < nowSec) {
        return oauthErrorRedirect(url, 'Google sign-in session expired. Please try again.');
      }

      try {
        const callbackUrl = `${url.origin}/api/auth/google/callback`;
        const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            code,
            client_id: env.GOOGLE_CLIENT_ID,
            client_secret: env.GOOGLE_CLIENT_SECRET,
            redirect_uri: callbackUrl,
            grant_type: 'authorization_code',
            code_verifier: stateData.codeVerifier,
          }).toString(),
        });

        if (!tokenRes.ok) {
          return oauthErrorRedirect(url, 'Failed to exchange Google authorization code');
        }
        const tokenData = (await tokenRes.json()) as { access_token?: string };
        if (!tokenData.access_token) {
          return oauthErrorRedirect(url, 'Google did not return an access token');
        }

        const profileRes = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
          headers: { Authorization: `Bearer ${tokenData.access_token}` },
        });
        if (!profileRes.ok) {
          return oauthErrorRedirect(url, 'Unable to read Google profile');
        }
        const profile = (await profileRes.json()) as {
          email?: string;
          email_verified?: boolean;
          name?: string;
        };

        const email = typeof profile.email === 'string' ? profile.email.trim().toLowerCase() : '';
        if (!email || profile.email_verified !== true) {
          return oauthErrorRedirect(url, 'A verified Google email address is required');
        }

        const existing = (await env.DB.prepare(
          'SELECT id, email, password_hash, password_salt, display_name FROM users WHERE email = ?'
        )
          .bind(email)
          .first()) as { id: string; email: string; display_name: string } | null;

        let userPayload: UserPayload;
        if (existing) {
          await env.DB.prepare('UPDATE users SET email_verified = 1 WHERE id = ?').bind(existing.id).run();
          userPayload = {
            id: existing.id,
            email: existing.email,
            display_name: existing.display_name || profile.name || email.split('@')[0],
          };
        } else {
          const userId = crypto.randomUUID();
          const displayName = (typeof profile.name === 'string' ? profile.name.trim() : '') || email.split('@')[0] || 'User';
          const randomSecret = bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
          const { hash, salt } = await hashPassword(randomSecret);
          const nowIso = new Date().toISOString();

          await env.DB.prepare(
            'INSERT INTO users (id, email, password_hash, password_salt, display_name, created_at, updated_at, email_verified) VALUES (?, ?, ?, ?, ?, ?, ?, 1)'
          )
            .bind(userId, email, hash, salt, displayName, nowIso, nowIso)
            .run();

          userPayload = { id: userId, email, display_name: displayName };
        }

        const jwt = await createJWT(userPayload as unknown as Record<string, unknown>, env.JWT_SECRET);
        const safeDest = isSafeRelativeRedirect(stateData.redirect || null);
        return oauthRedirectResponse(
          `${url.origin}/login#oauth_token=${encodeURIComponent(jwt)}&redirect=${encodeURIComponent(safeDest)}`
        );
      } catch {
        return oauthErrorRedirect(url, 'Unexpected error completing Google Sign-In');
      }
    }

    // POST /api/auth/signup
    if (url.pathname === '/api/auth/signup' && request.method === 'POST') {
      if (!checkAuthRateLimit(getAuthRateKey(request, env, 'auth-signup'), 10)) {
        return jsonResponse({ error: 'Too many signup attempts. Please wait and try again.' }, 429, request);
      }
      const parsed = await readBoundedJson<Record<string, unknown>>(request, 16 * 1024);
      if (!parsed.ok) {
        return jsonResponse({ error: parsed.error }, parsed.status, request);
      }
      const body = parsed.data;

      try {
        const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
        const password = typeof body.password === 'string' ? body.password.trim() : '';
        const displayName =
          (typeof body.displayName === 'string' ? body.displayName.trim() : '') || email.split('@')[0] || 'User';

        if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !password || password.length < 8) {
          return jsonResponse({ error: 'Valid email and password (minimum 8 characters) required' }, 400, request);
        }

        if (!env.JWT_SECRET) {
          return jsonResponse({ error: 'Server auth configuration missing' }, 500, request);
        }

        const existing = await env.DB.prepare('SELECT id FROM users WHERE email = ?').bind(email).first();
        if (existing) {
          return jsonResponse({ error: 'User with this email already exists' }, 409, request);
        }

        const { hash, salt } = await hashPassword(password);
        const requestedId = typeof body.id === 'string' ? body.id : '';
        const userId =
          /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(requestedId)
            ? requestedId
            : crypto.randomUUID();
        const now = new Date().toISOString();

        await env.DB.prepare(
          'INSERT INTO users (id, email, password_hash, password_salt, display_name, created_at, updated_at, email_verified) VALUES (?, ?, ?, ?, ?, ?, ?, 0)'
        )
          .bind(userId, email, hash, salt, displayName, now, now)
          .run();

        const user: UserPayload = { id: userId, email, display_name: displayName };
        const token = await createJWT(user as unknown as Record<string, unknown>, env.JWT_SECRET);

        // A failed email must not fail the signup. The user can request a new link from the dashboard.
        let verificationSent = false;
        try {
          verificationSent = await issueVerificationEmail(env, userId, email);
        } catch (mailErr) {
          console.error('[Verify] Could not issue verification email at signup:', mailErr);
        }

        return jsonResponse(
          { success: true, user: { ...user, email_verified: false }, token, verificationEmailSent: verificationSent },
          201,
          request
        );
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return jsonResponse({ error: 'Signup failed', details: message }, 500, request);
      }
    }

    // POST /api/auth/login
    if (url.pathname === '/api/auth/login' && request.method === 'POST') {
      if (!checkAuthRateLimit(getAuthRateKey(request, env, 'auth-login'), 20)) {
        return jsonResponse({ error: 'Too many login attempts. Please wait and try again.' }, 429, request);
      }
      const parsed = await readBoundedJson<Record<string, unknown>>(request, 16 * 1024);
      if (!parsed.ok) {
        return jsonResponse({ error: parsed.error }, parsed.status, request);
      }
      const body = parsed.data;

      try {
        const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
        const password = typeof body.password === 'string' ? body.password.trim() : '';
        const tfaCode = typeof body.tfaCode === 'string' ? body.tfaCode.trim() : undefined;

        if (!email || !password) {
          return jsonResponse({ error: 'Email and password are required' }, 400, request);
        }

        const row = (await env.DB.prepare(
          'SELECT id, email, password_hash, password_salt, display_name FROM users WHERE email = ?'
        )
          .bind(email)
          .first()) as { id: string; email: string; password_hash: string; password_salt: string; display_name: string } | null;

        if (!row) {
          return jsonResponse({ error: 'Invalid email or password' }, 401, request);
        }

        const { hash } = await hashPassword(password, row.password_salt);
        if (!timingSafeEqual(hash, row.password_hash)) {
          return jsonResponse({ error: 'Invalid email or password' }, 401, request);
        }

        // Check if user has 2FA enabled
        const tfaRow = (await env.DB.prepare(
          'SELECT enabled, secret, backup_codes, preferred_method, email_otp, email_otp_expires_at FROM user_tfa WHERE user_id = ?'
        ).bind(row.id).first()) as {
          enabled: number;
          secret: string;
          backup_codes: string;
          preferred_method: string;
          email_otp?: string;
          email_otp_expires_at?: string;
        } | null;

        if (tfaRow && tfaRow.enabled) {
          const method = tfaRow.preferred_method || 'totp';

          if (!tfaCode) {
            // Issue short-lived 2FA challenge token (valid for 5 minutes)
            if (!env.JWT_SECRET) {
              return jsonResponse({ error: 'Server auth configuration missing' }, 500, request);
            }
            const challengeToken = await createJWT({
              id: row.id,
              email: row.email,
              display_name: row.display_name,
              type: '2fa_challenge',
              exp: Math.floor(Date.now() / 1000) + 300,
            }, env.JWT_SECRET);

            if (method === 'email') {
              const otp = generateNumericOTP(6);
              const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();
              await env.DB.prepare(
                'UPDATE user_tfa SET email_otp = ?, email_otp_expires_at = ?, updated_at = ? WHERE user_id = ?'
              ).bind(otp, expiresAt, new Date().toISOString(), row.id).run();

              await send2FAEmail(env, row.email, otp);
            }

            return jsonResponse({
              require2FA: true,
              tempToken: challengeToken,
              method,
              emailMasked: maskEmail(row.email),
              email: row.email,
            }, 200, request);
          }

          // Verify provided 2FA code (Email OTP, TOTP or backup code)
          let valid = false;
          let newBackupCodesJson: string | null = null;

          if (method === 'email' && tfaRow.email_otp) {
            const nowIso = new Date().toISOString();
            if (timingSafeEqual(tfaRow.email_otp, tfaCode.trim()) && (!tfaRow.email_otp_expires_at || tfaRow.email_otp_expires_at > nowIso)) {
              valid = true;
              await env.DB.prepare('UPDATE user_tfa SET email_otp = NULL, email_otp_expires_at = NULL WHERE user_id = ?')
                .bind(row.id).run();
            }
          }

          if (!valid && tfaCode.replace(/\D/g, '').length === 6 && tfaRow.secret) {
            valid = await verifyTOTP(tfaRow.secret, tfaCode.replace(/\D/g, ''));
          }

          if (!valid && tfaRow.backup_codes) {
            try {
              const hashedList = JSON.parse(tfaRow.backup_codes) as string[];
              const backupCheck = await verifyBackupCode(tfaCode, hashedList);
              if (backupCheck.valid) {
                valid = true;
                newBackupCodesJson = JSON.stringify(backupCheck.remainingHashedCodes);
              }
            } catch {
              // Ignore backup code parse error
            }
          }

          if (!valid) {
            return jsonResponse({ error: 'Invalid 2FA code or backup code' }, 401, request);
          }

          if (newBackupCodesJson !== null) {
            await env.DB.prepare('UPDATE user_tfa SET backup_codes = ? WHERE user_id = ?')
              .bind(newBackupCodesJson, row.id)
              .run();
          }
        }

        const user: UserPayload = { id: row.id, email: row.email, display_name: row.display_name };
        if (!env.JWT_SECRET) {
          return jsonResponse({ error: 'Server auth configuration missing' }, 500, request);
        }
        const token = await createJWT(user as unknown as Record<string, unknown>, env.JWT_SECRET);

        return jsonResponse({ success: true, user, token }, 200, request);
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return jsonResponse({ error: 'Login failed', details: message }, 500, request);
      }
    }

    // POST /api/auth/login/2fa - Complete 2FA login challenge
    if (url.pathname === '/api/auth/login/2fa' && request.method === 'POST') {
      if (!checkAuthRateLimit(getAuthRateKey(request, env, 'auth-2fa'), 10)) {
        return jsonResponse({ error: 'Too many 2FA attempts. Please wait and try again.' }, 429, request);
      }
      const parsed = await readBoundedJson<Record<string, unknown>>(request, 16 * 1024);
      if (!parsed.ok) {
        return jsonResponse({ error: parsed.error }, parsed.status, request);
      }
      const body = parsed.data;

      try {
        const tempToken = typeof body.tempToken === 'string' ? body.tempToken.trim() : '';
        const code = typeof body.code === 'string' ? body.code.trim() : '';

        if (!tempToken || !code) {
          return jsonResponse({ error: 'Challenge token and code are required' }, 400, request);
        }

        if (!env.JWT_SECRET) {
          return jsonResponse({ error: 'Server auth configuration missing' }, 500, request);
        }

        const challenge = await verifyJWT(tempToken, env.JWT_SECRET);
        if (!challenge || challenge.type !== '2fa_challenge') {
          return jsonResponse({ error: '2FA session expired. Please sign in again.' }, 401, request);
        }

        const userRow = (await env.DB.prepare(
          'SELECT id, email, display_name FROM users WHERE id = ?'
        ).bind(challenge.id).first()) as { id: string; email: string; display_name: string } | null;

        if (!userRow) {
          return jsonResponse({ error: 'User not found' }, 404, request);
        }

        const tfaRow = (await env.DB.prepare(
          'SELECT enabled, secret, backup_codes, preferred_method, email_otp, email_otp_expires_at FROM user_tfa WHERE user_id = ?'
        ).bind(userRow.id).first()) as {
          enabled: number;
          secret: string;
          backup_codes: string;
          preferred_method: string;
          email_otp?: string;
          email_otp_expires_at?: string;
        } | null;

        if (!tfaRow || !tfaRow.enabled) {
          return jsonResponse({ error: '2FA is not enabled for this user' }, 400, request);
        }

        let valid = false;
        let newBackupCodesJson: string | null = null;
        const method = tfaRow.preferred_method || 'totp';

        // Check Email OTP
        if (tfaRow.email_otp) {
          const nowIso = new Date().toISOString();
          if (timingSafeEqual(tfaRow.email_otp, code.trim()) && (!tfaRow.email_otp_expires_at || tfaRow.email_otp_expires_at > nowIso)) {
            valid = true;
            await env.DB.prepare('UPDATE user_tfa SET email_otp = NULL, email_otp_expires_at = NULL WHERE user_id = ?')
              .bind(userRow.id).run();
          }
        }

        // Check Authenticator TOTP
        if (!valid && code.replace(/\D/g, '').length === 6 && tfaRow.secret) {
          valid = await verifyTOTP(tfaRow.secret, code.replace(/\D/g, ''));
        }

        // Check Backup codes
        if (!valid && tfaRow.backup_codes) {
          try {
            const hashedList = JSON.parse(tfaRow.backup_codes) as string[];
            const backupCheck = await verifyBackupCode(code, hashedList);
            if (backupCheck.valid) {
              valid = true;
              newBackupCodesJson = JSON.stringify(backupCheck.remainingHashedCodes);
            }
          } catch {
            // Ignore backup code check error
          }
        }

        if (!valid) {
          return jsonResponse({ error: 'Invalid 2FA code or backup code' }, 401, request);
        }

        if (newBackupCodesJson !== null) {
          await env.DB.prepare('UPDATE user_tfa SET backup_codes = ? WHERE user_id = ?')
            .bind(newBackupCodesJson, userRow.id)
            .run();
        }

        const user: UserPayload = { id: userRow.id, email: userRow.email, display_name: userRow.display_name };
        const token = await createJWT(user as unknown as Record<string, unknown>, env.JWT_SECRET);

        return jsonResponse({ success: true, user, token }, 200, request);
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return jsonResponse({ error: '2FA verification failed', details: message }, 500, request);
      }
    }

    // POST /api/auth/login/2fa/resend - Resend 2FA verification email code
    if (url.pathname === '/api/auth/login/2fa/resend' && request.method === 'POST') {
      const parsed = await readBoundedJson<Record<string, unknown>>(request, 16 * 1024);
      if (!parsed.ok) {
        return jsonResponse({ error: parsed.error }, parsed.status, request);
      }
      const body = parsed.data;

      try {
        const tempToken = typeof body.tempToken === 'string' ? body.tempToken.trim() : '';

        if (!tempToken) {
          return jsonResponse({ error: 'Challenge token is required' }, 400, request);
        }

        if (!env.JWT_SECRET) {
          return jsonResponse({ error: 'Server auth configuration missing' }, 500, request);
        }

        const challenge = await verifyJWT(tempToken, env.JWT_SECRET);
        if (!challenge || challenge.type !== '2fa_challenge') {
          return jsonResponse({ error: '2FA session expired. Please sign in again.' }, 401, request);
        }

        const userRow = (await env.DB.prepare(
          'SELECT id, email FROM users WHERE id = ?'
        ).bind(challenge.id).first()) as { id: string; email: string } | null;

        if (!userRow) {
          return jsonResponse({ error: 'User not found' }, 404, request);
        }

        const otp = generateNumericOTP(6);
        const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();
        const now = new Date().toISOString();

        await env.DB.prepare(
          'UPDATE user_tfa SET email_otp = ?, email_otp_expires_at = ?, updated_at = ? WHERE user_id = ?'
        ).bind(otp, expiresAt, now, userRow.id).run();

        await send2FAEmail(env, userRow.email, otp);

        return jsonResponse({
          success: true,
          message: `A new 6-digit verification code was sent to ${maskEmail(userRow.email)}`,
        }, 200, request);
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return jsonResponse({ error: 'Failed to resend code', details: message }, 500, request);
      }
    }

    // ------------------------------------------------------------------------
    // TWO-FACTOR AUTHENTICATION API ROUTES: /api/auth/tfa/*
    // ------------------------------------------------------------------------

    // GET /api/auth/tfa/status
    if (url.pathname === '/api/auth/tfa/status' && request.method === 'GET') {
      const user = await getAuthUser(request, env);
      if (!user) return jsonResponse({ error: 'Unauthorized' }, 401, request);

      const row = (await env.DB.prepare(
        'SELECT enabled, preferred_method, backup_codes FROM user_tfa WHERE user_id = ?'
      ).bind(user.id).first()) as { enabled: number; preferred_method: string; backup_codes: string } | null;

      const enabled = Boolean(row?.enabled);
      let backupCodesRemaining = 0;
      if (row?.backup_codes) {
        try {
          const list = JSON.parse(row.backup_codes);
          if (Array.isArray(list)) backupCodesRemaining = list.length;
        } catch {
          // Ignore invalid backup codes JSON
        }
      }

      return jsonResponse({
        enabled,
        preferred_method: row?.preferred_method || 'totp',
        totp_verified: enabled,
        backup_codes_remaining: backupCodesRemaining,
      }, 200, request);
    }

    // POST /api/auth/tfa/setup
    if (url.pathname === '/api/auth/tfa/setup' && request.method === 'POST') {
      const user = await getAuthUser(request, env);
      if (!user) return jsonResponse({ error: 'Unauthorized' }, 401, request);

      const randomBytes = crypto.getRandomValues(new Uint8Array(20));
      const secret = bytesToBase32(randomBytes);
      const issuer = 'ShadowFlow';
      const totpUri = `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(user.email)}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;

      const now = new Date().toISOString();
      await env.DB.prepare(
        `INSERT INTO user_tfa (user_id, enabled, secret, backup_codes, preferred_method, created_at, updated_at)
         VALUES (?, 0, ?, '[]', 'totp', ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET secret = ?, updated_at = ?`
      ).bind(user.id, secret, now, now, secret, now).run();

      return jsonResponse({
        secret,
        totp_uri: totpUri,
      }, 200, request);
    }

    // POST /api/auth/tfa/setup-email - Dispatch email OTP for 2FA setup
    if (url.pathname === '/api/auth/tfa/setup-email' && request.method === 'POST') {
      // Email-based 2FA only means something if the address belongs to the account holder.
      const gate = await requireVerifiedUser(request, env);
      if (gate.response) return gate.response;
      const user = gate.user;

      const otp = generateNumericOTP(6);
      const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();
      const now = new Date().toISOString();

      await env.DB.prepare(
        `INSERT INTO user_tfa (user_id, enabled, secret, backup_codes, preferred_method, email_otp, email_otp_expires_at, created_at, updated_at)
         VALUES (?, 0, '', '[]', 'email', ?, ?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET email_otp = ?, email_otp_expires_at = ?, updated_at = ?`
      ).bind(user.id, otp, expiresAt, now, now, otp, expiresAt, now).run();

      await send2FAEmail(env, user.email, otp);

      return jsonResponse({
        success: true,
        message: `A 6-digit verification code was sent to ${maskEmail(user.email)}`,
        email: user.email,
        emailMasked: maskEmail(user.email),
      }, 200, request);
    }

    // POST /api/auth/tfa/verify-and-enable
    if (url.pathname === '/api/auth/tfa/verify-and-enable' && request.method === 'POST') {
      const user = await getAuthUser(request, env);
      if (!user) return jsonResponse({ error: 'Unauthorized' }, 401, request);

      const parsed = await readBoundedJson<Record<string, unknown>>(request, 16 * 1024);
      if (!parsed.ok) {
        return jsonResponse({ error: parsed.error }, parsed.status, request);
      }
      const body = parsed.data;
      const code = typeof body.code === 'string' ? body.code.trim() : '';
      if (!code || code.length !== 6) {
        return jsonResponse({ error: 'A 6-digit verification code is required' }, 400, request);
      }

      const method = body.method === 'email' ? 'email' : 'totp';
      const secretArg = typeof body.secret === 'string' ? body.secret.trim() : '';

      if (method === 'email') {
        const row = (await env.DB.prepare(
          'SELECT email_otp, email_otp_expires_at FROM user_tfa WHERE user_id = ?'
        ).bind(user.id).first()) as { email_otp?: string; email_otp_expires_at?: string } | null;

        const nowIso = new Date().toISOString();
        if (!row || !row.email_otp || !timingSafeEqual(row.email_otp, code) || (row.email_otp_expires_at && row.email_otp_expires_at < nowIso)) {
          return jsonResponse({ valid: false, error: 'Invalid or expired email verification code. Please request a new code.' }, 400, request);
        }

        const { plainCodes, hashedCodes } = await generateHashedBackupCodes(8);
        const now = new Date().toISOString();

        await env.DB.prepare(
          `INSERT INTO user_tfa (user_id, enabled, secret, backup_codes, preferred_method, email_otp, email_otp_expires_at, created_at, updated_at)
           VALUES (?, 1, '', ?, 'email', NULL, NULL, ?, ?)
           ON CONFLICT(user_id) DO UPDATE SET enabled = 1, preferred_method = 'email', backup_codes = ?, email_otp = NULL, email_otp_expires_at = NULL, updated_at = ?`
        ).bind(user.id, JSON.stringify(hashedCodes), now, now, JSON.stringify(hashedCodes), now).run();

        return jsonResponse({
          success: true,
          valid: true,
          message: 'Two-factor authentication (Email Verification) enabled successfully',
          backupCodes: plainCodes,
        }, 200, request);
      }

      // Default: Authenticator TOTP
      const row = (await env.DB.prepare(
        'SELECT secret FROM user_tfa WHERE user_id = ?'
      ).bind(user.id).first()) as { secret: string } | null;

      const secretToVerify = secretArg || row?.secret;
      if (!secretToVerify) {
        return jsonResponse({ error: 'No 2FA setup in progress. Please initiate setup first.' }, 400, request);
      }

      const isValid = await verifyTOTP(secretToVerify, code);
      if (!isValid) {
        return jsonResponse({ valid: false, error: 'Invalid verification code. Please check your authenticator app.' }, 400, request);
      }

      // Generate 8 fresh backup codes
      const { plainCodes, hashedCodes } = await generateHashedBackupCodes(8);
      const now = new Date().toISOString();

      await env.DB.prepare(
        `INSERT INTO user_tfa (user_id, enabled, secret, backup_codes, preferred_method, created_at, updated_at)
         VALUES (?, 1, ?, ?, 'totp', ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET enabled = 1, secret = ?, backup_codes = ?, preferred_method = 'totp', updated_at = ?`
      ).bind(user.id, secretToVerify, JSON.stringify(hashedCodes), now, now, secretToVerify, JSON.stringify(hashedCodes), now).run();

      return jsonResponse({
        success: true,
        valid: true,
        message: 'Two-factor authentication (Authenticator App) enabled successfully',
        backupCodes: plainCodes,
      }, 200, request);
    }

    // POST /api/auth/tfa/disable
    if (url.pathname === '/api/auth/tfa/disable' && request.method === 'POST') {
      const user = await getAuthUser(request, env);
      if (!user) return jsonResponse({ error: 'Unauthorized' }, 401, request);

      const now = new Date().toISOString();
      await env.DB.prepare(
        'UPDATE user_tfa SET enabled = 0, updated_at = ? WHERE user_id = ?'
      ).bind(now, user.id).run();

      return jsonResponse({ success: true, message: 'Two-factor authentication disabled' }, 200, request);
    }

    // POST /api/auth/tfa/generate-backup-codes
    if (url.pathname === '/api/auth/tfa/generate-backup-codes' && request.method === 'POST') {
      const user = await getAuthUser(request, env);
      if (!user) return jsonResponse({ error: 'Unauthorized' }, 401, request);

      const row = (await env.DB.prepare(
        'SELECT enabled FROM user_tfa WHERE user_id = ?'
      ).bind(user.id).first()) as { enabled: number } | null;

      if (!row || !row.enabled) {
        return jsonResponse({ error: '2FA is not enabled on this account' }, 400, request);
      }

      const { plainCodes, hashedCodes } = await generateHashedBackupCodes(8);
      const now = new Date().toISOString();
      await env.DB.prepare(
        'UPDATE user_tfa SET backup_codes = ?, updated_at = ? WHERE user_id = ?'
      ).bind(JSON.stringify(hashedCodes), now, user.id).run();

      return jsonResponse({ success: true, codes: plainCodes }, 200, request);
    }

    // GET /api/auth/me
    if (url.pathname === '/api/auth/me' && request.method === 'GET') {
      const user = await getAuthUser(request, env);
      if (!user) {
        return jsonResponse({ error: 'Unauthorized' }, 401, request);
      }
      const emailVerified = await isEmailVerified(user.id, env);
      return jsonResponse({ user: { ...user, email_verified: emailVerified } }, 200, request);
    }

    // POST /api/auth/verify-email - consume a single-use token from the emailed link.
    // The link opens a page in the app that sends this POST, so mail scanners that
    // prefetch links with GET cannot burn the token.
    if (url.pathname === '/api/auth/verify-email' && request.method === 'POST') {
      const parsed = await readBoundedJson<Record<string, unknown>>(request, 16 * 1024, { allowEmpty: true });
      if (!parsed.ok) {
        return jsonResponse({ error: parsed.error }, parsed.status, request);
      }

      try {
        const token = typeof parsed.data.token === 'string' ? parsed.data.token.trim().toLowerCase() : '';
        const invalid = () =>
          jsonResponse({ error: 'This verification link is invalid or has expired. Request a new one from your dashboard.' }, 400, request);

        if (!/^[a-f0-9]{64}$/.test(token)) return invalid();

        const tokenHash = await sha256Hex(token);
        const row = (await env.DB.prepare(
          'SELECT id, user_id, email, expires_at, used_at FROM email_verifications WHERE token_hash = ?'
        )
          .bind(tokenHash)
          .first()) as { id: string; user_id: string; email: string; expires_at: string; used_at: string | null } | null;

        const nowIso = new Date().toISOString();
        if (!row || row.used_at || row.expires_at < nowIso) return invalid();

        // The token only counts if the account still has the address it was sent to.
        const owner = (await env.DB.prepare('SELECT email FROM users WHERE id = ?').bind(row.user_id).first()) as {
          email: string;
        } | null;
        if (!owner || owner.email !== row.email) return invalid();

        await env.DB.batch([
          env.DB.prepare('UPDATE users SET email_verified = 1, updated_at = ? WHERE id = ?').bind(nowIso, row.user_id),
          env.DB.prepare('UPDATE email_verifications SET used_at = ? WHERE id = ?').bind(nowIso, row.id),
        ]);

        return jsonResponse({ success: true, message: 'Email confirmed' }, 200, request);
      } catch (err: unknown) {
        console.error('[Verify] verify-email failed:', err);
        return jsonResponse({ error: 'Could not verify email right now. Please try again.' }, 500, request);
      }
    }

    // POST /api/auth/resend-verification - send a fresh link to the signed-in user
    if (url.pathname === '/api/auth/resend-verification' && request.method === 'POST') {
      const user = await getAuthUser(request, env);
      if (!user) return jsonResponse({ error: 'Unauthorized' }, 401, request);

      if (await isEmailVerified(user.id, env)) {
        return jsonResponse({ success: true, alreadyVerified: true }, 200, request);
      }

      try {
        const last = (await env.DB.prepare(
          'SELECT created_at FROM email_verifications WHERE user_id = ? ORDER BY created_at DESC LIMIT 1'
        )
          .bind(user.id)
          .first()) as { created_at: string } | null;

        if (last) {
          const waitMs = EMAIL_VERIFY_RESEND_COOLDOWN_MS - (Date.now() - new Date(last.created_at).getTime());
          if (waitMs > 0) {
            return jsonResponse(
              { error: `Please wait ${Math.ceil(waitMs / 1000)} seconds before requesting another email.`, code: 'RESEND_COOLDOWN' },
              429,
              request
            );
          }
        }

        const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
        const countRow = (await env.DB.prepare(
          'SELECT COUNT(*) AS n FROM email_verifications WHERE user_id = ? AND created_at > ?'
        )
          .bind(user.id, since)
          .first()) as { n: number } | null;
        if ((countRow?.n || 0) >= EMAIL_VERIFY_MAX_PER_DAY) {
          return jsonResponse(
            { error: 'Daily limit for verification emails reached. Try again tomorrow.', code: 'RESEND_LIMIT' },
            429,
            request
          );
        }

        const sent = await issueVerificationEmail(env, user.id, user.email);
        if (!sent) {
          return jsonResponse({ error: 'We could not send the email right now. Please try again shortly.' }, 502, request);
        }
        return jsonResponse({ success: true, message: 'Verification email sent' }, 200, request);
      } catch (err: unknown) {
        console.error('[Verify] resend-verification failed:', err);
        return jsonResponse({ error: 'Could not send verification email right now.' }, 500, request);
      }
    }

    // POST /api/auth/logout
    if (url.pathname === '/api/auth/logout' && request.method === 'POST') {
      return jsonResponse({ success: true, message: 'Logged out successfully' }, 200, request);
    }

    // ------------------------------------------------------------------------
    // AUDIT LOGS API ROUTES: /api/audit-logs
    // ------------------------------------------------------------------------

    // GET /api/audit-logs - list user audit logs
    if (url.pathname === '/api/audit-logs' && request.method === 'GET') {
      const user = await getAuthUser(request, env);
      if (!user) {
        return jsonResponse({ error: 'Unauthorized' }, 401, request);
      }

      const rawLimit = parseInt(url.searchParams.get('limit') || '50', 10);
      const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(rawLimit, 1), 200) : 50;
      const resourceType = url.searchParams.get('resource_type')?.trim();
      const resourceId = url.searchParams.get('resource_id')?.trim();
      const action = url.searchParams.get('action')?.trim();

      let query = 'SELECT id, user_id, action, resource_type, resource_id, details, created_at FROM audit_logs WHERE user_id = ?';
      const params: (string | number)[] = [user.id];

      if (resourceType) {
        query += ' AND resource_type = ?';
        params.push(resourceType);
      }
      if (resourceId) {
        query += ' AND resource_id = ?';
        params.push(resourceId);
      }
      if (action) {
        query += ' AND action = ?';
        params.push(action);
      }

      query += ' ORDER BY created_at DESC LIMIT ?';
      params.push(limit);

      const rows = await env.DB.prepare(query).bind(...params).all<Record<string, unknown>>();
      const logs = (rows.results || []).map((row) => ({
        id: String(row.id),
        user_id: String(row.user_id),
        action: String(row.action),
        resource_type: String(row.resource_type),
        resource_id: String(row.resource_id),
        details: safeJsonParse(row.details, {}),
        created_at: String(row.created_at),
      }));

      return jsonResponse({ success: true, count: logs.length, logs }, 200, request);
    }

    // DELETE /api/audit-logs - prune audit logs older than a timestamp
    if (url.pathname === '/api/audit-logs' && request.method === 'DELETE') {
      const user = await getAuthUser(request, env);
      if (!user) {
        return jsonResponse({ error: 'Unauthorized' }, 401, request);
      }

      const before = url.searchParams.get('before')?.trim();
      if (!before || isNaN(Date.parse(before))) {
        return jsonResponse({ error: 'Missing or invalid "before" ISO timestamp parameter' }, 400, request);
      }

      const now = new Date().toISOString();
      if (before > now) {
        return jsonResponse({ error: '"before" timestamp cannot be in the future' }, 400, request);
      }

      const rawLimit = parseInt(url.searchParams.get('limit') || '500', 10);
      const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(rawLimit, 1), 1000) : 500;

      await env.DB.prepare(
        'DELETE FROM audit_logs WHERE user_id = ? AND created_at < ?'
      )
        .bind(user.id, before)
        .run();

      const auditId = randomId('audit');
      await env.DB.prepare(
        'INSERT INTO audit_logs (id, user_id, action, resource_type, resource_id, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
      )
        .bind(
          auditId,
          user.id,
          'audit.prune',
          'audit_logs',
          user.id,
          JSON.stringify({ before, limit, purgedAt: now }),
          now
        )
        .run();

      return jsonResponse(
        {
          success: true,
          purgedBefore: before,
          limit,
          purgedAt: now,
        },
        200,
        request
      );
    }

    // ------------------------------------------------------------------------
    // WORKFLOWS API ROUTES: /api/workflows/*
    // ------------------------------------------------------------------------

    // GET /api/workflows - list user's workflows
    if (url.pathname === '/api/workflows' && request.method === 'GET') {
      const user = await getAuthUser(request, env);
      if (!user) {
        return jsonResponse({ error: 'Unauthorized' }, 401, request);
      }

      const rows = await env.DB.prepare(
        'SELECT id, name, description, is_active, updated_at, created_at, nodes, edges, settings FROM workflows WHERE user_id = ? ORDER BY updated_at DESC'
      )
        .bind(user.id)
        .all<Record<string, unknown>>();

      const workflows = (rows.results || []).map((row: Record<string, unknown>) => ({
        id: String(row.id),
        name: String(row.name),
        description: String(row.description || ''),
        is_active: Boolean(row.is_active),
        created_at: String(row.created_at),
        updated_at: String(row.updated_at),
        nodes: safeJsonParse(row.nodes, []),
        edges: safeJsonParse(row.edges, []),
        settings: safeJsonParse(row.settings, {}),
      }));

      return jsonResponse({ workflows }, 200, request);
    }

    // POST /api/workflows/validate - lint & validate workflow topology and node configurations
    if (url.pathname === '/api/workflows/validate' && request.method === 'POST') {
      const parsed = await readBoundedJson<Record<string, unknown>>(request, 512 * 1024, { allowEmpty: true });
      if (!parsed.ok) {
        return jsonResponse({ error: parsed.error }, parsed.status, request);
      }
      const rawBody = parsed.data;
      const target = (
        rawBody.workflow && typeof rawBody.workflow === 'object' && !Array.isArray(rawBody.workflow)
          ? rawBody.workflow
          : rawBody
      ) as Record<string, unknown>;

      const nodes = Array.isArray(target.nodes) ? (target.nodes as DagNodeInput[]) : [];
      const edges = Array.isArray(target.edges) ? (target.edges as DagEdgeInput[]) : [];
      const report = analyzeWorkflowGraph(nodes, edges);

      return jsonResponse({ success: true, ...report }, 200, request);
    }

    // POST /api/workflows/import - import portable workflow snapshot
    if (url.pathname === '/api/workflows/import' && request.method === 'POST') {
      const user = await getAuthUser(request, env);
      if (!user) {
        return jsonResponse({ error: 'Unauthorized' }, 401, request);
      }

      const parsed = await readBoundedJson<Record<string, unknown>>(request, 512 * 1024);
      if (!parsed.ok) {
        return jsonResponse({ error: parsed.error }, parsed.status, request);
      }
      const rawBody = parsed.data;
      const wfCandidate = (
        rawBody.workflow && typeof rawBody.workflow === 'object' && !Array.isArray(rawBody.workflow)
          ? rawBody.workflow
          : rawBody
      ) as Record<string, unknown>;

      const validationErr = validateWorkflowPayload(wfCandidate);
      if (validationErr) {
        return jsonResponse({ error: `Invalid workflow import format: ${validationErr}` }, 400, request);
      }
      if (!Array.isArray(wfCandidate.nodes) || !Array.isArray(wfCandidate.edges)) {
        return jsonResponse({ error: 'Invalid workflow import format: nodes and edges arrays are required' }, 400, request);
      }

      try {
        const id = randomId('wf');
        const name = (typeof wfCandidate.name === 'string' ? wfCandidate.name.trim() : '') || 'Imported Workflow';
        const description = typeof wfCandidate.description === 'string' ? wfCandidate.description.trim() : '';
        const nodesVal = wfCandidate.nodes || [];
        const edgesVal = wfCandidate.edges || [];
        const settingsVal = wfCandidate.settings || {};
        const variablesVal = wfCandidate.variables || {};
        const nodesStr = JSON.stringify(nodesVal);
        const edgesStr = JSON.stringify(edgesVal);
        const settingsStr = JSON.stringify(settingsVal);
        const isActive = wfCandidate.is_active === true ? 1 : 0;
        const now = new Date().toISOString();
        const versionId = randomId('ver');
        const auditId = randomId('aud');

        await env.DB.batch([
          env.DB.prepare(
            'INSERT INTO workflows (id, user_id, name, description, nodes, edges, settings, is_active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
          ).bind(id, user.id, name, description, nodesStr, edgesStr, settingsStr, isActive, now, now),
          env.DB.prepare(
            'INSERT INTO workflow_versions (id, workflow_id, version, nodes, edges, settings, created_by, change_summary, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
          ).bind(versionId, id, 1, nodesStr, edgesStr, settingsStr, user.id, 'Imported from JSON', now),
          env.DB.prepare(
            'INSERT INTO audit_logs (id, user_id, action, resource_type, resource_id, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
          ).bind(
            auditId,
            user.id,
            'workflow.import',
            'workflow',
            id,
            JSON.stringify({ name, nodeCount: Array.isArray(nodesVal) ? nodesVal.length : 0 }),
            now
          ),
        ]);

        return jsonResponse(
          {
            success: true,
            message: 'Workflow imported successfully',
            workflow: {
              id,
              user_id: user.id,
              name,
              description,
              nodes: nodesVal,
              edges: edgesVal,
              settings: settingsVal,
              variables: variablesVal,
              is_active: Boolean(isActive),
              version: 1,
              created_at: now,
              updated_at: now,
            },
          },
          201,
          request
        );
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return jsonResponse({ error: 'Failed to import workflow', details: message }, 500, request);
      }
    }

    // POST /api/workflows - create new workflow
    if (url.pathname === '/api/workflows' && request.method === 'POST') {
      const user = await getAuthUser(request, env);
      if (!user) {
        return jsonResponse({ error: 'Unauthorized' }, 401, request);
      }

      const parsed = await readBoundedJson<{
        name?: unknown;
        description?: unknown;
        nodes?: unknown;
        edges?: unknown;
        settings?: unknown;
        is_active?: unknown;
      }>(request, 512 * 1024);
      if (!parsed.ok) {
        return jsonResponse({ error: parsed.error }, parsed.status, request);
      }
      const body = parsed.data;
      const validationErr = validateWorkflowPayload(body);
      if (validationErr) {
        return jsonResponse({ error: validationErr }, 400, request);
      }

      try {
        const id = randomId('wf');
        const name = (typeof body.name === 'string' ? body.name.trim() : '') || 'Untitled Workflow';
        const description = typeof body.description === 'string' ? body.description.trim() : '';
        const nodesVal = body.nodes || [];
        const edgesVal = body.edges || [];
        const settingsVal = body.settings || {};
        const nodesStr = JSON.stringify(nodesVal);
        const edgesStr = JSON.stringify(edgesVal);
        const settingsStr = JSON.stringify(settingsVal);
        const isActive = body.is_active !== false ? 1 : 0;
        const now = new Date().toISOString();

        const versionId = randomId('ver');
        const auditId = randomId('audit');

        await env.DB.batch([
          env.DB.prepare(
            'INSERT INTO workflows (id, user_id, name, description, nodes, edges, settings, is_active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
          ).bind(id, user.id, name, description, nodesStr, edgesStr, settingsStr, isActive, now, now),
          env.DB.prepare(
            'INSERT INTO workflow_versions (id, workflow_id, version, nodes, edges, settings, created_by, change_summary, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
          ).bind(versionId, id, 1, nodesStr, edgesStr, settingsStr, user.id, 'Initial creation', now),
          env.DB.prepare(
            'INSERT INTO audit_logs (id, user_id, action, resource_type, resource_id, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
          ).bind(
            auditId,
            user.id,
            'workflow.create',
            'workflow',
            id,
            JSON.stringify({ name, nodeCount: Array.isArray(nodesVal) ? nodesVal.length : 0 }),
            now
          ),
        ]);

        return jsonResponse(
          {
            success: true,
            workflow: {
              id,
              user_id: user.id,
              name,
              description,
              nodes: nodesVal,
              edges: edgesVal,
              settings: settingsVal,
              is_active: Boolean(isActive),
              created_at: now,
              updated_at: now,
            },
          },
          201,
          request
        );
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return jsonResponse({ error: 'Failed to create workflow', details: message }, 500, request);
      }
    }

    // GET /api/workflows/:id
    if (url.pathname.startsWith('/api/workflows/') && request.method === 'GET') {
      const user = await getAuthUser(request, env);
      if (!user) {
        return jsonResponse({ error: 'Unauthorized' }, 401, request);
      }

      const parts = url.pathname.split('/');
      const workflowId = parts[3];
      if (!workflowId) {
        return jsonResponse({ error: 'Workflow not found' }, 404, request);
      }

      if (parts[4] === 'versions') {
        if (parts.length > 5) {
          return jsonResponse({ error: 'Workflow subresource not found' }, 404, request);
        }
        const wf = await env.DB.prepare('SELECT id FROM workflows WHERE id = ? AND user_id = ?').bind(workflowId, user.id).first();
        if (!wf) {
          return jsonResponse({ error: 'Workflow not found' }, 404, request);
        }

        // GET /api/workflows/:id/versions
        const rows = await env.DB.prepare(
          'SELECT id, version, change_summary, created_at FROM workflow_versions WHERE workflow_id = ? ORDER BY version DESC'
        )
          .bind(workflowId)
          .all();
        return jsonResponse({ versions: rows.results || [] }, 200, request);
      }

      if (parts[4] === 'runs') {
        if (parts.length > 6) {
          return jsonResponse({ error: 'Workflow subresource not found' }, 404, request);
        }
        const wf = await env.DB.prepare('SELECT id FROM workflows WHERE id = ? AND user_id = ?')
          .bind(workflowId, user.id)
          .first();
        if (!wf) {
          return jsonResponse({ error: 'Workflow not found' }, 404, request);
        }

        const runId = parts.length === 6 ? parts[5].trim() : '';
        if (runId) {
          const runRow = (await env.DB.prepare(
            'SELECT id, workflow_id, status, started_at, finished_at, error_log, logs FROM workflow_runs WHERE id = ? AND workflow_id = ?'
          )
            .bind(runId, workflowId)
            .first()) as Record<string, unknown> | null;

          if (!runRow) {
            return jsonResponse({ error: 'Run not found' }, 404, request);
          }
          return jsonResponse({ run: formatWorkflowRunRow(runRow) }, 200, request);
        }

        const rawLimit = parseInt(url.searchParams.get('limit') || '25', 10);
        const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(rawLimit, 1), 100) : 25;
        const rows = await env.DB.prepare(
          'SELECT id, workflow_id, status, started_at, finished_at, error_log, logs FROM workflow_runs WHERE workflow_id = ? ORDER BY started_at DESC LIMIT ?'
        )
          .bind(workflowId, limit)
          .all<Record<string, unknown>>();
        const runs = (rows.results || []).map(formatWorkflowRunRow);
        return jsonResponse({ runs, count: runs.length }, 200, request);
      }

      if (parts[4] === 'export') {
        if (parts.length > 5) {
          return jsonResponse({ error: 'Workflow subresource not found' }, 404, request);
        }
        const row = (await env.DB.prepare('SELECT * FROM workflows WHERE id = ? AND user_id = ?')
          .bind(workflowId, user.id)
          .first()) as Record<string, unknown> | null;
        if (!row) {
          return jsonResponse({ error: 'Workflow not found' }, 404, request);
        }

        const exportPayload = {
          format: 'shadowflow-workflow',
          schemaVersion: 1,
          exportedAt: new Date().toISOString(),
          generator: 'ShadowFlow/1.0.2',
          workflow: {
            id: row.id,
            name: row.name,
            description: row.description || '',
            nodes: safeJsonParse(row.nodes, []),
            edges: safeJsonParse(row.edges, []),
            variables: safeJsonParse(row.variables, {}),
            settings: safeJsonParse(row.settings, {}),
            version: row.version ?? 1,
            is_active: Boolean(row.is_active),
            created_at: row.created_at,
            updated_at: row.updated_at,
          },
        };

        return jsonResponse(exportPayload, 200, request, {
          'Content-Disposition': `attachment; filename="workflow-${workflowId}.json"`,
        });
      }

      if (parts[4] === 'validate') {
        if (parts.length > 5) {
          return jsonResponse({ error: 'Workflow subresource not found' }, 404, request);
        }
        const row = (await env.DB.prepare('SELECT * FROM workflows WHERE id = ? AND user_id = ?')
          .bind(workflowId, user.id)
          .first()) as Record<string, unknown> | null;
        if (!row) {
          return jsonResponse({ error: 'Workflow not found' }, 404, request);
        }
        const nodes = safeJsonParse<DagNodeInput[]>(row.nodes, []);
        const edges = safeJsonParse<DagEdgeInput[]>(row.edges, []);
        const report = analyzeWorkflowGraph(nodes, edges);
        return jsonResponse(
          {
            success: true,
            workflowId,
            workflowName: String(row.name),
            ...report,
          },
          200,
          request
        );
      }

      if (parts[4] === 'audit-logs') {
        if (parts.length > 5) {
          return jsonResponse({ error: 'Workflow subresource not found' }, 404, request);
        }
        const wf = await env.DB.prepare('SELECT id FROM workflows WHERE id = ? AND user_id = ?')
          .bind(workflowId, user.id)
          .first();
        if (!wf) {
          return jsonResponse({ error: 'Workflow not found' }, 404, request);
        }

        const rawLimit = parseInt(url.searchParams.get('limit') || '50', 10);
        const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(rawLimit, 1), 100) : 50;
        const rows = await env.DB.prepare(
          'SELECT id, user_id, action, resource_type, resource_id, details, created_at FROM audit_logs WHERE user_id = ? AND resource_type = ? AND resource_id = ? ORDER BY created_at DESC LIMIT ?'
        )
          .bind(user.id, 'workflow', workflowId, limit)
          .all<Record<string, unknown>>();

        const logs = (rows.results || []).map((row) => ({
          id: String(row.id),
          user_id: String(row.user_id),
          action: String(row.action),
          resource_type: String(row.resource_type),
          resource_id: String(row.resource_id),
          details: safeJsonParse(row.details, {}),
          created_at: String(row.created_at),
        }));

        return jsonResponse({ success: true, workflowId, count: logs.length, logs }, 200, request);
      }

      if (parts[4]) {
        return jsonResponse({ error: 'Workflow subresource not found' }, 404, request);
      }

      const row = (await env.DB.prepare('SELECT * FROM workflows WHERE id = ? AND user_id = ?').bind(workflowId, user.id).first()) as Record<string, unknown> | null;
      if (!row) {
        return jsonResponse({ error: 'Workflow not found' }, 404, request);
      }

      return jsonResponse(
        {
          workflow: {
            ...row,
            is_active: Boolean(row.is_active),
            nodes: safeJsonParse(row.nodes, []),
            edges: safeJsonParse(row.edges, []),
            settings: safeJsonParse(row.settings, {}),
          },
        },
        200,
        request
      );
    }

    // POST /api/workflows/:id/versions/:versionId/restore & POST /api/workflows/:id/execute
    if (url.pathname.startsWith('/api/workflows/') && request.method === 'POST') {
      const parts = url.pathname.split('/');

      if (parts.length === 5 && parts[3].trim() && (parts[4] === 'duplicate' || parts[4] === 'clone')) {
        const user = await getAuthUser(request, env);
        if (!user) {
          return jsonResponse({ error: 'Unauthorized' }, 401, request);
        }

        const workflowId = parts[3].trim();
        const wf = (await env.DB.prepare('SELECT * FROM workflows WHERE id = ? AND user_id = ?')
          .bind(workflowId, user.id)
          .first()) as Record<string, unknown> | null;

        if (!wf) {
          return jsonResponse({ error: 'Workflow not found' }, 404, request);
        }

        let customName = '';
        const parsedBody = await readBoundedJson<{ name?: unknown }>(request, 64 * 1024, { allowEmpty: true });
        if (parsedBody.ok && typeof parsedBody.data?.name === 'string') {
          customName = parsedBody.data.name.trim();
        }

        const newId = randomId('wf');
        const originalName = String(wf.name || 'Workflow');
        const clonedName = (customName || `${originalName} (Copy)`).slice(0, 200);
        const description = wf.description ? String(wf.description) : '';
        const nodesStr = String(wf.nodes || '[]');
        const edgesStr = String(wf.edges || '[]');
        const settingsStr = String(wf.settings || '{}');
        const now = new Date().toISOString();
        const versionId = randomId('ver');
        const auditId = randomId('aud');

        await env.DB.batch([
          env.DB.prepare(
            'INSERT INTO workflows (id, user_id, name, description, nodes, edges, settings, is_active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
          ).bind(newId, user.id, clonedName, description, nodesStr, edgesStr, settingsStr, 0, now, now),
          env.DB.prepare(
            'INSERT INTO workflow_versions (id, workflow_id, version, nodes, edges, settings, created_by, change_summary, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
          ).bind(versionId, newId, 1, nodesStr, edgesStr, settingsStr, user.id, `Cloned from ${workflowId}`, now),
          env.DB.prepare(
            'INSERT INTO audit_logs (id, user_id, action, resource_type, resource_id, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
          ).bind(
            auditId,
            user.id,
            'workflow.duplicate',
            'workflow',
            newId,
            JSON.stringify({ originalWorkflowId: workflowId, name: clonedName }),
            now
          ),
        ]);

        return jsonResponse(
          {
            success: true,
            message: 'Workflow duplicated successfully',
            workflow: {
              id: newId,
              user_id: user.id,
              name: clonedName,
              description,
              nodes: safeJsonParse(nodesStr, []),
              edges: safeJsonParse(edgesStr, []),
              settings: safeJsonParse(settingsStr, {}),
              is_active: false,
              created_at: now,
              updated_at: now,
            },
          },
          201,
          request
        );
      }

      if (
        parts.length === 7 &&
        parts[3].trim() &&
        parts[4] === 'runs' &&
        parts[5].trim() &&
        (parts[6] === 'replay' || parts[6] === 'retry')
      ) {
        const user = await getAuthUser(request, env);
        if (!user) {
          return jsonResponse({ error: 'Unauthorized' }, 401, request);
        }

        const workflowId = parts[3].trim();
        const runId = parts[5].trim();

        const wf = (await env.DB.prepare('SELECT * FROM workflows WHERE id = ? AND user_id = ?')
          .bind(workflowId, user.id)
          .first()) as Record<string, unknown> | null;

        if (!wf) {
          return jsonResponse({ error: 'Workflow not found' }, 404, request);
        }

        const runRow = (await env.DB.prepare(
          'SELECT id, workflow_id, status, started_at, finished_at, error_log, logs FROM workflow_runs WHERE id = ? AND workflow_id = ?'
        )
          .bind(runId, workflowId)
          .first()) as Record<string, unknown> | null;

        if (!runRow) {
          return jsonResponse({ error: 'Run not found' }, 404, request);
        }

        let overrideInput: unknown = undefined;
        const parsedBody = await readBoundedJson<{ overrideInput?: unknown }>(request, 64 * 1024, { allowEmpty: true });
        if (parsedBody.ok && parsedBody.data && typeof parsedBody.data === 'object' && 'overrideInput' in parsedBody.data) {
          overrideInput = parsedBody.data.overrideInput;
        }

        let inputToRun: unknown = overrideInput;
        if (inputToRun === undefined) {
          const parsedLogs = safeJsonParse<Array<{ output?: unknown }>>(runRow.logs, []);
          inputToRun =
            parsedLogs.length > 0 && parsedLogs[0]?.output !== undefined
              ? parsedLogs[0].output
              : { replayedFromRunId: runId };
        }

        const nodes = safeJsonParse<DagNodeInput[]>(wf.nodes, []);
        const edges = safeJsonParse<DagEdgeInput[]>(wf.edges, []);
        const startedAt = new Date().toISOString();
        const replayedRunId = randomId('exec');
        const dagResult = await executeDagGraph(nodes, edges, inputToRun);
        const finishedAt = new Date().toISOString();

        try {
          const auditId = randomId('audit');
          await env.DB.batch([
            env.DB.prepare(
              'INSERT INTO workflow_runs (id, workflow_id, status, started_at, finished_at, error_log, logs) VALUES (?, ?, ?, ?, ?, ?, ?)'
            ).bind(
              replayedRunId,
              workflowId,
              dagResult.ok ? 'success' : 'failed',
              startedAt,
              finishedAt,
              dagResult.ok ? null : dagResult.error,
              JSON.stringify(
                dagResult.ok
                  ? dagResult.stepTraces
                  : [{ error: dagResult.error, cycleNodes: dagResult.cycleNodes, replayedFrom: runId }]
              )
            ),
            env.DB.prepare(
              'INSERT INTO audit_logs (id, user_id, action, resource_type, resource_id, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
            ).bind(
              auditId,
              user.id,
              'workflow.replay',
              'workflow',
              workflowId,
              JSON.stringify({ replayedFromRunId: runId, newRunId: replayedRunId, ok: dagResult.ok }),
              finishedAt
            ),
          ]);
        } catch {
          // Continue even if run logging fails
        }

        return jsonResponse(
          {
            success: true,
            replayedRunId,
            originalRunId: runId,
            workflowId,
            status: dagResult.ok ? 'success' : 'failed',
            startedAt,
            finishedAt,
            execution: dagResult,
          },
          201,
          request
        );
      }

      if (
        parts.length === 7 &&
        parts[3].trim() &&
        parts[4] === 'runs' &&
        parts[5].trim() &&
        (parts[6] === 'cancel' || parts[6] === 'abort')
      ) {
        const user = await getAuthUser(request, env);
        if (!user) {
          return jsonResponse({ error: 'Unauthorized' }, 401, request);
        }

        const workflowId = parts[3].trim();
        const runId = parts[5].trim();

        const wf = (await env.DB.prepare('SELECT id FROM workflows WHERE id = ? AND user_id = ?')
          .bind(workflowId, user.id)
          .first()) as Record<string, unknown> | null;

        if (!wf) {
          return jsonResponse({ error: 'Workflow not found' }, 404, request);
        }

        const runRow = (await env.DB.prepare(
          'SELECT id, workflow_id, status FROM workflow_runs WHERE id = ? AND workflow_id = ?'
        )
          .bind(runId, workflowId)
          .first()) as Record<string, unknown> | null;

        if (!runRow) {
          return jsonResponse({ error: 'Run not found' }, 404, request);
        }

        const now = new Date().toISOString();
        const auditId = randomId('audit');

        await env.DB.batch([
          env.DB.prepare(
            'UPDATE workflow_runs SET status = ?, finished_at = ? WHERE id = ? AND workflow_id = ?'
          ).bind('cancelled', now, runId, workflowId),
          env.DB.prepare(
            'INSERT INTO audit_logs (id, user_id, action, resource_type, resource_id, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
          ).bind(
            auditId,
            user.id,
            'workflow.cancel',
            'workflow',
            workflowId,
            JSON.stringify({ runId, previousStatus: runRow.status, cancelledAt: now }),
            now
          ),
        ]);

        return jsonResponse(
          {
            success: true,
            runId,
            workflowId,
            status: 'cancelled',
            previousStatus: runRow.status,
            cancelledAt: now,
          },
          200,
          request
        );
      }

      if (parts.length === 7 && parts[3].trim() && parts[4] === 'versions' && parts[5].trim() && parts[6] === 'restore') {
        const user = await getAuthUser(request, env);
        if (!user) {
          return jsonResponse({ error: 'Unauthorized' }, 401, request);
        }

        const workflowId = parts[3].trim();
        const versionId = parts[5].trim();
        const wf = (await env.DB.prepare(
          'SELECT id, user_id, name, description, is_active FROM workflows WHERE id = ? AND user_id = ?'
        )
          .bind(workflowId, user.id)
          .first()) as Record<string, unknown> | null;

        if (!wf) {
          return jsonResponse({ error: 'Workflow not found' }, 404, request);
        }

        const targetVer = (await env.DB.prepare(
          'SELECT id, workflow_id, version, nodes, edges, settings FROM workflow_versions WHERE id = ? AND workflow_id = ?'
        )
          .bind(versionId, workflowId)
          .first()) as Record<string, unknown> | null;

        if (!targetVer) {
          return jsonResponse({ error: 'Version not found' }, 404, request);
        }

        const lastVer = (await env.DB.prepare('SELECT MAX(version) as max_v FROM workflow_versions WHERE workflow_id = ?')
          .bind(workflowId)
          .first()) as { max_v: number } | null;
        const nextVer = (lastVer?.max_v || 0) + 1;
        const newVersionId = randomId('ver');
        const now = new Date().toISOString();
        const nodesStr = typeof targetVer.nodes === 'string' ? targetVer.nodes : JSON.stringify(targetVer.nodes || []);
        const edgesStr = typeof targetVer.edges === 'string' ? targetVer.edges : JSON.stringify(targetVer.edges || []);
        const settingsStr =
          typeof targetVer.settings === 'string' ? targetVer.settings : JSON.stringify(targetVer.settings || {});
        const restoredFromVersion = Number(targetVer.version);
        const auditId = randomId('audit');

        await env.DB.batch([
          env.DB.prepare('UPDATE workflows SET nodes = ?, edges = ?, settings = ?, updated_at = ? WHERE id = ?').bind(
            nodesStr,
            edgesStr,
            settingsStr,
            now,
            workflowId
          ),
          env.DB.prepare(
            'INSERT INTO workflow_versions (id, workflow_id, version, nodes, edges, settings, created_by, change_summary, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
          ).bind(
            newVersionId,
            workflowId,
            nextVer,
            nodesStr,
            edgesStr,
            settingsStr,
            user.id,
            `Restored from version ${restoredFromVersion}`,
            now
          ),
          env.DB.prepare(
            'INSERT INTO audit_logs (id, user_id, action, resource_type, resource_id, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
          ).bind(
            auditId,
            user.id,
            'workflow.restore',
            'workflow',
            workflowId,
            JSON.stringify({ versionId, restoredFromVersion, newVersion: nextVer }),
            now
          ),
        ]);

        return jsonResponse(
          {
            success: true,
            workflowId,
            restoredFromVersion,
            newVersion: nextVer,
            updated_at: now,
          },
          200,
          request
        );
      }

      if (parts.length !== 5 || !parts[3].trim() || parts[4] !== 'execute') {
        return jsonResponse({ error: 'API Endpoint Not Found', path: url.pathname }, 404, request);
      }

      const user = await getAuthUser(request, env);
      if (!user) {
        return jsonResponse({ error: 'Unauthorized' }, 401, request);
      }

      const workflowId = parts[3].trim();
      const wf = (await env.DB.prepare(
        'SELECT id, name, nodes, edges, is_active FROM workflows WHERE id = ? AND user_id = ?'
      )
        .bind(workflowId, user.id)
        .first()) as Record<string, unknown> | null;

      if (!wf) {
        return jsonResponse({ error: 'Workflow not found' }, 404, request);
      }

      const { text: rawBody, tooLarge } = await readBoundedText(request, 256 * 1024);
      if (tooLarge) {
        return jsonResponse({ error: 'Payload Too Large: maximum execution payload is 256KB' }, 413, request);
      }

      let bodyInput: unknown = {};
      if (rawBody.trim().length > 0) {
        try {
          const parsed = JSON.parse(rawBody) as { input?: unknown };
          bodyInput = parsed.input ?? {};
        } catch {
          return jsonResponse({ error: 'Invalid JSON execution payload' }, 400, request);
        }
      }

      const nodes = safeJsonParse<DagNodeInput[]>(wf.nodes, []);
      const edges = safeJsonParse<DagEdgeInput[]>(wf.edges, []);
      const startedAt = new Date().toISOString();
      const executionId = randomId('exec');
      const dagResult = await executeDagGraph(nodes, edges, bodyInput);
      const finishedAt = new Date().toISOString();

      try {
        await env.DB.prepare(
          'INSERT INTO workflow_runs (id, workflow_id, status, started_at, finished_at, error_log, logs) VALUES (?, ?, ?, ?, ?, ?, ?)'
        )
          .bind(
            executionId,
            workflowId,
            dagResult.ok ? 'success' : 'failed',
            startedAt,
            finishedAt,
            dagResult.ok ? null : dagResult.error,
            JSON.stringify(
              dagResult.ok ? dagResult.stepTraces : [{ error: dagResult.error, cycleNodes: dagResult.cycleNodes }]
            )
          )
          .run();
      } catch {
        // Continue even if run logging fails
      }

      if (!dagResult.ok) {
        return jsonResponse(
          {
            success: false,
            executionId,
            workflowId,
            workflowName: String(wf.name),
            error: dagResult.error,
            cycleNodes: dagResult.cycleNodes,
          },
          dagResult.status,
          request
        );
      }

      return jsonResponse(
        {
          success: true,
          executionId,
          runId: executionId,
          workflowId,
          workflowName: String(wf.name),
          isActive: Boolean(wf.is_active),
          nodesCount: nodes.length,
          edgesCount: edges.length,
          executionOrder: dagResult.executionOrder,
          stepsExecuted: dagResult.stepsExecuted,
          stepTraces: dagResult.stepTraces,
          output: dagResult.output,
          totalDurationMs: dagResult.totalDurationMs,
          processedAt: finishedAt,
        },
        200,
        request
      );
    }

    // PUT /api/workflows/:id
    if (url.pathname.startsWith('/api/workflows/') && request.method === 'PUT') {
      const parts = url.pathname.split('/');
      if (parts.length !== 4 || !parts[3].trim()) {
        return jsonResponse({ error: 'API Endpoint Not Found', path: url.pathname }, 404, request);
      }
      const workflowId = parts[3].trim();

      const user = await getAuthUser(request, env);
      if (!user) {
        return jsonResponse({ error: 'Unauthorized' }, 401, request);
      }

      const parsed = await readBoundedJson<{
        name?: unknown;
        description?: unknown;
        nodes?: unknown;
        edges?: unknown;
        settings?: unknown;
        is_active?: unknown;
        change_summary?: unknown;
      }>(request, 512 * 1024);
      if (!parsed.ok) {
        return jsonResponse({ error: parsed.error }, parsed.status, request);
      }
      const body = parsed.data;
      const validationErr = validateWorkflowPayload(body, true);
      if (validationErr) {
        return jsonResponse({ error: validationErr }, 400, request);
      }

      try {
        const existing = (await env.DB.prepare(
          'SELECT id, user_id, name, description, nodes, edges, settings, is_active FROM workflows WHERE id = ?'
        )
          .bind(workflowId)
          .first()) as Record<string, unknown> | null;

        if (!existing) {
          return jsonResponse({ error: 'Workflow not found' }, 404, request);
        }
        if (existing.user_id !== user.id) {
          return jsonResponse({ error: 'Forbidden' }, 403, request);
        }

        const now = new Date().toISOString();
        const nextName =
          body.name !== undefined
            ? String(body.name).trim() || 'Untitled Workflow'
            : String(existing.name || 'Untitled Workflow');
        const nextDescription =
          body.description !== undefined ? String(body.description).trim() : String(existing.description || '');
        const nodesStr =
          body.nodes !== undefined
            ? JSON.stringify(body.nodes)
            : typeof existing.nodes === 'string'
              ? existing.nodes
              : JSON.stringify(existing.nodes || []);
        const edgesStr =
          body.edges !== undefined
            ? JSON.stringify(body.edges)
            : typeof existing.edges === 'string'
              ? existing.edges
              : JSON.stringify(existing.edges || []);
        const settingsStr =
          body.settings !== undefined
            ? JSON.stringify(body.settings)
            : typeof existing.settings === 'string'
              ? existing.settings
              : JSON.stringify(existing.settings || {});
        const isActive = body.is_active !== undefined ? (body.is_active ? 1 : 0) : Number(existing.is_active ?? 1);
        const changeSummary =
          typeof body.change_summary === 'string' && body.change_summary.trim()
            ? body.change_summary.trim()
            : `Updated at ${now}`;

        // Save a version
        const lastVer = (await env.DB.prepare('SELECT MAX(version) as max_v FROM workflow_versions WHERE workflow_id = ?')
          .bind(workflowId)
          .first()) as { max_v: number } | null;
        const nextVer = (lastVer?.max_v || 0) + 1;
        const versionId = randomId('ver');
        const auditId = randomId('audit');

        await env.DB.batch([
          env.DB.prepare(
            'UPDATE workflows SET name = ?, description = ?, nodes = ?, edges = ?, settings = ?, is_active = ?, updated_at = ? WHERE id = ?'
          ).bind(nextName, nextDescription, nodesStr, edgesStr, settingsStr, isActive, now, workflowId),
          env.DB.prepare(
            'INSERT INTO workflow_versions (id, workflow_id, version, nodes, edges, settings, created_by, change_summary, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
          ).bind(versionId, workflowId, nextVer, nodesStr, edgesStr, settingsStr, user.id, changeSummary, now),
          env.DB.prepare(
            'INSERT INTO audit_logs (id, user_id, action, resource_type, resource_id, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
          ).bind(
            auditId,
            user.id,
            'workflow.update',
            'workflow',
            workflowId,
            JSON.stringify({ version: nextVer, changeSummary, name: nextName }),
            now
          ),
        ]);

        return jsonResponse({ success: true, version: nextVer, updated_at: now }, 200, request);
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return jsonResponse({ error: 'Update failed', details: message }, 500, request);
      }
    }

    // DELETE /api/workflows/:id
    if (url.pathname.startsWith('/api/workflows/') && request.method === 'DELETE') {
      const parts = url.pathname.split('/');
      if (parts.length !== 4 || !parts[3].trim()) {
        return jsonResponse({ error: 'API Endpoint Not Found', path: url.pathname }, 404, request);
      }
      const workflowId = parts[3].trim();

      const user = await getAuthUser(request, env);
      if (!user) {
        return jsonResponse({ error: 'Unauthorized' }, 401, request);
      }

      const existing = (await env.DB.prepare('SELECT id, user_id, name FROM workflows WHERE id = ?').bind(workflowId).first()) as {
        id: string;
        user_id: string;
        name: string;
      } | null;

      if (!existing) {
        return jsonResponse({ error: 'Workflow not found' }, 404, request);
      }
      if (existing.user_id !== user.id) {
        return jsonResponse({ error: 'Forbidden' }, 403, request);
      }

      const auditId = randomId('audit');
      const now = new Date().toISOString();
      await env.DB.batch([
        env.DB.prepare('DELETE FROM workflow_versions WHERE workflow_id = ?').bind(workflowId),
        env.DB.prepare('DELETE FROM workflow_runs WHERE workflow_id = ?').bind(workflowId),
        env.DB.prepare('DELETE FROM workflows WHERE id = ?').bind(workflowId),
        env.DB.prepare(
          'INSERT INTO audit_logs (id, user_id, action, resource_type, resource_id, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
        ).bind(auditId, user.id, 'workflow.delete', 'workflow', workflowId, JSON.stringify({ name: existing.name || '' }), now),
      ]);
      return jsonResponse({ success: true, message: 'Workflow deleted' }, 200, request);
    }

    // ------------------------------------------------------------------------
    // USER CREDENTIALS API ROUTES: /api/credentials/*
    // ------------------------------------------------------------------------

    // GET /api/credentials
    if (url.pathname === '/api/credentials' && request.method === 'GET') {
      const user = await getAuthUser(request, env);
      if (!user) {
        return jsonResponse({ error: 'Unauthorized' }, 401, request);
      }

      const rows = await env.DB.prepare('SELECT id, provider, name, data, created_at, updated_at FROM user_credentials WHERE user_id = ?')
        .bind(user.id)
        .all<Record<string, unknown>>();

      const credentials = (rows.results || []).map((row: Record<string, unknown>) => ({
        id: String(row.id),
        provider: String(row.provider),
        name: String(row.name),
        data: safeJsonParse(row.data, {}),
        created_at: String(row.created_at),
        updated_at: String(row.updated_at),
      }));

      return jsonResponse({ credentials }, 200, request);
    }

    // POST /api/credentials
    if (url.pathname === '/api/credentials' && request.method === 'POST') {
      const gate = await requireVerifiedUser(request, env);
      if (gate.response) return gate.response;
      const user = gate.user;

      const parsed = await readBoundedJson<{ provider?: unknown; name?: unknown; data?: unknown }>(request, 64 * 1024);
      if (!parsed.ok) {
        return jsonResponse({ error: parsed.error }, parsed.status, request);
      }
      const body = parsed.data;
      if (body.provider !== undefined && typeof body.provider !== 'string') {
        return jsonResponse({ error: 'provider must be a string' }, 400, request);
      }
      if (body.name !== undefined && typeof body.name !== 'string') {
        return jsonResponse({ error: 'name must be a string' }, 400, request);
      }
      if (body.data !== undefined && (typeof body.data !== 'object' || body.data === null || Array.isArray(body.data))) {
        return jsonResponse({ error: 'data must be a JSON object' }, 400, request);
      }

      try {
        const id = randomId('crd');
        const now = new Date().toISOString();
        const provider = (typeof body.provider === 'string' ? body.provider.trim() : '') || 'generic';
        const name = (typeof body.name === 'string' ? body.name.trim() : '') || 'API Key';
        const dataObj = body.data || {};

        await env.DB.prepare(
          'INSERT INTO user_credentials (id, user_id, provider, name, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
        )
          .bind(id, user.id, provider, name, JSON.stringify(dataObj), now, now)
          .run();

        return jsonResponse({ success: true, id }, 201, request);
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return jsonResponse({ error: 'Failed to save credential', details: message }, 500, request);
      }
    }

    // DELETE /api/credentials/:id
    if (url.pathname.startsWith('/api/credentials/') && request.method === 'DELETE') {
      const parts = url.pathname.split('/');
      if (parts.length !== 4 || !parts[3].trim()) {
        return jsonResponse({ error: 'API Endpoint Not Found', path: url.pathname }, 404, request);
      }
      const credId = parts[3].trim();

      const user = await getAuthUser(request, env);
      if (!user) {
        return jsonResponse({ error: 'Unauthorized' }, 401, request);
      }

      await env.DB.prepare('DELETE FROM user_credentials WHERE id = ? AND user_id = ?').bind(credId, user.id).run();
      return jsonResponse({ success: true, message: 'Credential deleted' }, 200, request);
    }

    // ------------------------------------------------------------------------
    // WEBHOOKS, AI GENERATION & EXECUTION
    // ------------------------------------------------------------------------

    // Webhook receiver endpoint
    if (url.pathname.startsWith('/webhook/')) {
      const rawPathSuffix = url.pathname.slice('/webhook/'.length).replace(/\/+$/, '');
      if (!rawPathSuffix) {
        return jsonResponse({ error: 'Missing workflow ID in webhook path' }, 400, request);
      }
      if (rawPathSuffix.includes('/')) {
        return jsonResponse({ error: 'Invalid webhook path', path: url.pathname }, 404, request);
      }
      const workflowId = rawPathSuffix.trim();
      if (!workflowId) {
        return jsonResponse({ error: 'Missing workflow ID in webhook path' }, 400, request);
      }

      const { text: rawBody, tooLarge } =
        request.method === 'GET' || request.method === 'HEAD'
          ? { text: '', tooLarge: false }
          : await readBoundedText(request, 256 * 1024);
      if (tooLarge) {
        return jsonResponse({ error: 'Payload Too Large: maximum webhook payload is 256KB' }, 413, request);
      }

      let payload: unknown = null;
      const contentType = (request.headers.get('content-type') || '').toLowerCase();
      if (contentType.includes('application/json') && rawBody.trim().length > 0) {
        try {
          payload = JSON.parse(rawBody);
        } catch {
          return jsonResponse({ error: 'Invalid JSON webhook payload' }, 400, request);
        }
      } else if (rawBody.length > 0) {
        payload = rawBody;
      }

      let wf: Record<string, unknown> | null = null;
      try {
        wf = (await env.DB.prepare(
          'SELECT id, name, nodes, edges, settings, is_active FROM workflows WHERE id = ?'
        )
          .bind(workflowId)
          .first()) as Record<string, unknown> | null;
      } catch {
        wf = null;
      }

      if (wf) {
        if (Number(wf.is_active) === 0) {
          return jsonResponse({ error: 'Workflow is inactive', workflowId, isActive: false }, 409, request);
        }

        const settings = safeJsonParse<Record<string, unknown>>(wf.settings, {});
        if (typeof settings.webhookSecret === 'string' && settings.webhookSecret.trim().length > 0) {
          const sigHeader = request.headers.get('X-ShadowFlow-Signature');
          if (!sigHeader) {
            return jsonResponse({ error: 'Missing X-ShadowFlow-Signature header' }, 401, request);
          }
          const normalizedSig = sigHeader.trim().replace(/^sha256=/i, '').toLowerCase();
          const rawTs = (request.headers.get('X-ShadowFlow-Timestamp') || '').trim();
          if (settings.requireTimestamp === true && !rawTs) {
            return jsonResponse({ error: 'Missing X-ShadowFlow-Timestamp header' }, 401, request);
          }

          let signedPayload = rawBody;
          if (rawTs) {
            const maxSkewCfg =
              typeof settings.maxSkewSeconds === 'number' && Number.isFinite(settings.maxSkewSeconds)
                ? settings.maxSkewSeconds
                : 300;
            const maxSkewSec = Math.min(Math.max(Math.floor(maxSkewCfg), 1), 3600);
            if (!/^\d+$/.test(rawTs) || Math.abs(Math.floor(Date.now() / 1000) - Number(rawTs)) > maxSkewSec) {
              return jsonResponse({ error: 'Webhook timestamp expired or outside replay window' }, 401, request);
            }
            signedPayload = `${rawTs}.${rawBody}`;
          }

          const expectedHex = await computeHmacSha256Hex(settings.webhookSecret, signedPayload);
          if (!timingSafeEqual(normalizedSig, expectedHex)) {
            return jsonResponse({ error: 'Invalid webhook signature' }, 401, request);
          }
        }

        const nodes = safeJsonParse<DagNodeInput[]>(wf.nodes, []);
        const edges = safeJsonParse<DagEdgeInput[]>(wf.edges, []);
        if (nodes.length > 0) {
          const executionId = randomId('exec');
          const startedAt = new Date().toISOString();
          const dagResult = await executeDagGraph(nodes, edges, payload ?? {});
          const finishedAt = new Date().toISOString();

          try {
            await env.DB.prepare(
              'INSERT INTO workflow_runs (id, workflow_id, status, started_at, finished_at, error_log, logs) VALUES (?, ?, ?, ?, ?, ?, ?)'
            )
              .bind(
                executionId,
                workflowId,
                dagResult.ok ? 'success' : 'failed',
                startedAt,
                finishedAt,
                dagResult.ok ? null : dagResult.error,
                JSON.stringify(
                  dagResult.ok ? dagResult.stepTraces : [{ error: dagResult.error, cycleNodes: dagResult.cycleNodes }]
                )
              )
              .run();
          } catch {
            // Silently continue if run logging fails
          }

          if (!dagResult.ok) {
            return jsonResponse(
              {
                success: false,
                executedDag: true,
                workflowId,
                workflowName: String(wf.name || ''),
                executionId,
                receivedAt: startedAt,
                error: dagResult.error,
                cycleNodes: dagResult.cycleNodes,
                status: 'failed',
              },
              dagResult.status,
              request
            );
          }

          return jsonResponse(
            {
              success: true,
              executedDag: true,
              workflowId,
              workflowName: String(wf.name || ''),
              executionId,
              receivedAt: startedAt,
              processedAt: finishedAt,
              executionOrder: dagResult.executionOrder,
              stepsExecuted: dagResult.stepsExecuted,
              stepTraces: dagResult.stepTraces,
              output: dagResult.output,
              totalDurationMs: dagResult.totalDurationMs,
              status: 'completed',
            },
            202,
            request
          );
        }
      }

      const executionId = randomId('exec');
      const now = new Date().toISOString();

      try {
        await env.DB.prepare(
          'INSERT INTO workflow_runs (id, workflow_id, status, started_at, finished_at, error_log, logs) VALUES (?, ?, ?, ?, ?, ?, ?)'
        )
          .bind(executionId, workflowId, 'success', now, now, null, JSON.stringify([payload]))
          .run();
      } catch {
        // Silently continue if foreign key check fails
      }

      return jsonResponse(
        {
          success: true,
          executedDag: false,
          workflowId,
          executionId,
          receivedAt: now,
          payloadSummary: typeof payload === 'object' && payload !== null ? Object.keys(payload) : typeof payload,
          status: 'completed',
        },
        202,
        request
      );
    }

    // GET /api/copilot/usage - Check daily AI usage and quota by plan
    if (url.pathname === '/api/copilot/usage' && request.method === 'GET') {
      try {
        const { userId, isAuthenticated } = await getEffectiveUserId(request, env);
        const { plan, limit } = await getUserPlan(userId, env);
        const today = new Date().toISOString().slice(0, 10);
        let used = 0;
        try {
          const row = (await env.DB.prepare('SELECT count FROM ai_usage WHERE user_id = ? AND request_date = ?').bind(userId, today).first()) as { count: number } | null;
          used = row?.count || 0;
        } catch {
          // Ignore usage query error
        }
        const remaining = limit >= 999999 ? 999999 : Math.max(0, limit - used);
        return jsonResponse(
          {
            plan,
            limit: limit >= 999999 ? 'unlimited' : limit,
            used,
            remaining: limit >= 999999 ? 'unlimited' : remaining,
            isAuthenticated,
            resetTimeUtc: '00:00 UTC',
          },
          200,
          request
        );
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return jsonResponse({ error: 'Failed to retrieve AI usage', details: message }, 500, request);
      }
    }

    // POST /api/copilot/chat - Built-in AI Copilot with Daily Quota (20 Free / 100 Pro / Unlimited Max)
    if (url.pathname === '/api/copilot/chat' && request.method === 'POST') {
      const parsed = await readBoundedJson<{
        prompt?: unknown;
        messages?: unknown;
        formatJson?: unknown;
      }>(request, 128 * 1024);
      if (!parsed.ok) {
        return jsonResponse({ error: parsed.error }, parsed.status, request);
      }
      const body = parsed.data;

      let messages: Array<{ role: string; content: string }> | undefined;
      if (body.messages !== undefined) {
        if (!Array.isArray(body.messages) || body.messages.length === 0 || body.messages.length > 50) {
          return jsonResponse({ error: 'messages must be a non-empty array with at most 50 entries' }, 400, request);
        }
        const validated: Array<{ role: string; content: string }> = [];
        for (const item of body.messages) {
          if (
            !item ||
            typeof item !== 'object' ||
            Array.isArray(item) ||
            typeof (item as { role?: unknown }).role !== 'string' ||
            !(item as { role: string }).role.trim() ||
            typeof (item as { content?: unknown }).content !== 'string'
          ) {
            return jsonResponse({ error: 'Each message must include a non-empty role and string content' }, 400, request);
          }
          validated.push({
            role: (item as { role: string }).role.trim(),
            content: (item as { content: string }).content,
          });
        }
        messages = validated;
      } else if (typeof body.prompt === 'string' && body.prompt.trim().length > 0) {
        messages = [
          {
            role: 'system',
            content:
              'You are Shadow Flow Copilot, an expert AI workflow architect. Return concise, direct architectural guidance or valid JSON for workflow steps. No excessive conversational filler.',
          },
          { role: 'user', content: body.prompt.trim() },
        ];
      } else {
        return jsonResponse({ error: 'Missing prompt or messages parameter' }, 400, request);
      }

      try {
        const { userId } = await getEffectiveUserId(request, env);
        const quota = await checkAndIncrementUsage(userId, env);

        if (!quota.allowed) {
          return jsonResponse(
            {
              error: `Daily AI limit reached (${quota.used}/${quota.limit} requests). Upgrade to Pro for 100 requests/day or Max for unlimited.`,
              code: 'QUOTA_EXCEEDED',
              plan: quota.plan,
              limit: quota.limit,
              used: quota.used,
              remaining: 0,
            },
            429,
            request
          );
        }

        const isJson = Boolean(body.formatJson);
        const { content, model } = await callGroqAI(messages, isJson, env);

        return jsonResponse(
          {
            success: true,
            content,
            generatedBy: model,
            usage: {
              plan: quota.plan,
              limit: quota.limit >= 999999 ? 'unlimited' : quota.limit,
              used: quota.used,
              remaining: quota.remaining >= 999999 ? 'unlimited' : quota.remaining,
            },
          },
          200,
          request
        );
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return jsonResponse({ error: 'Copilot generation failed', details: message }, 500, request);
      }
    }

    // GET /api/copilot/memory - Fetch synced graph memory nodes for the authenticated user
    if (url.pathname === '/api/copilot/memory' && request.method === 'GET') {
      const user = await getAuthUser(request, env);
      if (!user) {
        return jsonResponse({ error: 'Unauthorized' }, 401, request);
      }
      try {
        const rows = await env.DB.prepare(
          'SELECT id, node_type as type, label, data, created_at as createdAt, updated_at as updatedAt FROM user_graph_memory WHERE user_id = ? ORDER BY updated_at DESC LIMIT 100'
        )
          .bind(user.id)
          .all<Record<string, unknown>>();

        const nodes = (rows.results || []).map((row: Record<string, unknown>) => {
          let properties = {};
          try {
            properties = JSON.parse(String(row.data || '{}'));
          } catch {
            // Ignore property parse errors
          }
          return {
            id: row.id,
            type: row.type,
            label: row.label,
            properties,
            createdAt: row.createdAt,
            updatedAt: row.updatedAt,
          };
        });

        return jsonResponse({ nodes, edges: [] }, 200, request);
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return jsonResponse({ error: 'Failed to fetch graph memory', details: message }, 500, request);
      }
    }

    // POST /api/copilot/memory - Upsert graph memory nodes from client
    if (url.pathname === '/api/copilot/memory' && request.method === 'POST') {
      const user = await getAuthUser(request, env);
      if (!user) {
        return jsonResponse({ error: 'Unauthorized' }, 401, request);
      }

      const parsed = await readBoundedJson<{ nodes?: unknown }>(request, 256 * 1024);
      if (!parsed.ok) {
        return jsonResponse({ error: parsed.error }, parsed.status, request);
      }
      const rawNodes = parsed.data.nodes;
      if (!Array.isArray(rawNodes)) {
        return jsonResponse({ error: 'Missing or invalid "nodes" array' }, 400, request);
      }
      if (rawNodes.length > 200) {
        return jsonResponse({ error: 'Maximum of 200 memory nodes allowed per request' }, 400, request);
      }

      try {
        const now = new Date().toISOString();
        const stmts: D1PreparedStatement[] = [];
        const upsertSql = `INSERT INTO user_graph_memory (id, user_id, node_type, label, data, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               label = excluded.label,
               node_type = excluded.node_type,
               data = excluded.data,
               updated_at = excluded.updated_at
             WHERE user_graph_memory.user_id = excluded.user_id`;

        for (const item of rawNodes) {
          if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
          const node = item as { id?: unknown; type?: unknown; label?: unknown; properties?: unknown };
          const id = typeof node.id === 'string' ? node.id.trim() : '';
          const label = typeof node.label === 'string' ? node.label.trim() : '';
          if (!id || !label) continue;
          const nodeType = typeof node.type === 'string' && node.type.trim() ? node.type.trim() : 'concept';
          const props =
            node.properties && typeof node.properties === 'object' && !Array.isArray(node.properties)
              ? node.properties
              : {};
          stmts.push(
            env.DB.prepare(upsertSql).bind(id, user.id, nodeType, label, JSON.stringify(props), now, now)
          );
        }

        if (stmts.length > 0) {
          await env.DB.batch(stmts);
        }

        return jsonResponse({ success: true, count: stmts.length }, 200, request);
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return jsonResponse({ error: 'Failed to save graph memory', details: message }, 500, request);
      }
    }

    // ------------------------------------------------------------------------
    // BLOGS & AUTONOMOUS SEO ENGINE ENDPOINTS: /api/blogs and /api/seo/*
    // ------------------------------------------------------------------------

    // GET /api/blogs - List all published technical articles
    if (url.pathname === '/api/blogs' && (request.method === 'GET' || request.method === 'HEAD')) {
      try {
        const rows = await env.DB.prepare(
          'SELECT id, slug, title, excerpt, content, category, published_at as publishedAt, updated_at as updatedAt, reading_time_minutes as readingTimeMinutes, author, author_role as authorRole, target_keyword as targetKeyword, tags, schema_json_ld as schemaJsonLd FROM blogs ORDER BY published_at DESC'
        ).all<Record<string, unknown>>();

        const posts = (rows.results || []).map((row: Record<string, unknown>) => {
          let tags = [];
          let schemaJsonLd = {};
          try { tags = JSON.parse(String(row.tags || '[]')); } catch { /* ignore */ }
          try { schemaJsonLd = JSON.parse(String(row.schemaJsonLd || '{}')); } catch { /* ignore */ }

          return {
            ...row,
            tags,
            schemaJsonLd,
            readTime: `${Number(row.readingTimeMinutes) || 6} min read`,
            url: `https://shadowflow.work/blog/${row.slug}`,
          };
        });

        return jsonResponse(
          { success: true, count: posts.length, posts },
          200,
          request,
          { 'Cache-Control': 'public, max-age=120, s-maxage=300' }
        );
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return jsonResponse({ error: 'Failed to fetch blogs', details: message }, 500, request);
      }
    }

    // GET /api/blogs/:slug - Get single blog post by slug (supports JSON and raw Markdown)
    if (url.pathname.startsWith('/api/blogs/') && (request.method === 'GET' || request.method === 'HEAD')) {
      const rawSlug = url.pathname.slice('/api/blogs/'.length).trim();
      const baseSlug = rawSlug.replace(/\.md$/, '').replace(/\/markdown$/, '');
      const slug = BLOG_SLUG_REDIRECTS[baseSlug] || baseSlug;
      const wantsMarkdown = rawSlug.endsWith('.md') || rawSlug.endsWith('/markdown') || Boolean(request.headers.get('accept')?.includes('text/markdown'));
      try {
        const row = (await env.DB.prepare(
          'SELECT id, slug, title, excerpt, content, category, published_at as publishedAt, updated_at as updatedAt, reading_time_minutes as readingTimeMinutes, author, author_role as authorRole, target_keyword as targetKeyword, tags, schema_json_ld as schemaJsonLd FROM blogs WHERE slug = ?'
        ).bind(slug).first()) as Record<string, unknown> | null;

        if (!row) {
          if (wantsMarkdown) {
            return new Response('# 404 Not Found\n\nBlog post not found.', {
              status: 404,
              headers: { 'Content-Type': 'text/markdown; charset=utf-8', 'Access-Control-Allow-Origin': '*' },
            });
          }
          return jsonResponse({ error: 'Blog post not found' }, 404, request);
        }

        if (wantsMarkdown) {
          return new Response(String(row.content || ''), {
            status: 200,
            headers: {
              'Content-Type': 'text/markdown; charset=utf-8',
              'Cache-Control': 'public, max-age=300, s-maxage=600',
              'Access-Control-Allow-Origin': '*',
            },
          });
        }

        let tags = [];
        let schemaJsonLd = {};
        try { tags = JSON.parse(String(row.tags || '[]')); } catch { /* ignore */ }
        try { schemaJsonLd = JSON.parse(String(row.schemaJsonLd || '{}')); } catch { /* ignore */ }

        return jsonResponse(
          {
            success: true,
            post: {
              ...row,
              tags,
              schemaJsonLd,
              readTime: `${Number(row.readingTimeMinutes) || 6} min read`,
              url: `https://shadowflow.work/blog/${row.slug}`,
            },
          },
          200,
          request,
          { 'Cache-Control': 'public, max-age=120, s-maxage=300' }
        );
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return jsonResponse({ error: 'Failed to fetch blog post', details: message }, 500, request);
      }
    }

    // POST /api/blogs - Create or update a blog post (Protected: Admin or Internal Bot)
    if (url.pathname === '/api/blogs' && request.method === 'POST') {
      const isInternalBot = isInternalRequest(request, env, true);
      if (!isInternalBot) {
        const adminAuth = await requireAdmin(request, env);
        if (!adminAuth.ok) {
          return jsonResponse({ error: adminAuth.error }, adminAuth.status, request);
        }
      }

      const parsed = await readBoundedJson<Record<string, unknown>>(request, 512 * 1024);
      if (!parsed.ok) {
        return jsonResponse({ error: parsed.error }, parsed.status, request);
      }
      const body = parsed.data;

      try {
        const slug = typeof body.slug === 'string' ? body.slug.trim() : '';
        const title = typeof body.title === 'string' ? body.title.trim() : '';
        const content = typeof body.content === 'string' ? body.content.trim() : '';

        if (!slug || !title || !content) {
          return jsonResponse({ error: 'Missing required fields: slug, title, content' }, 400, request);
        }
        if (!/^[a-z0-9][a-z0-9_-]{0,127}$/i.test(slug)) {
          return jsonResponse({ error: 'Invalid slug format: use alphanumeric characters, hyphens, or underscores only' }, 400, request);
        }

        const id = typeof body.id === 'string' && body.id.trim() ? body.id.trim() : `blog_${slug}`;
        const excerpt = String(body.excerpt || body.description || content.slice(0, 160).replace(/[#*`]/g, '').trim());
        const category = String(body.category || 'AI Automation');
        const now = new Date().toISOString();
        const publishedAt = String(body.publishedAt || body.published_at || now.split('T')[0]);
        const rawReadingTime = Number(body.readingTimeMinutes);
        const readingTime = Number.isFinite(rawReadingTime) && rawReadingTime > 0
          ? Math.round(rawReadingTime)
          : Math.max(1, Math.ceil(content.split(/\s+/).length / 200));

        const rawAuthor = body.author;
        const authorObj = rawAuthor && typeof rawAuthor === 'object' ? (rawAuthor as Record<string, unknown>) : null;
        const author = authorObj
          ? String(authorObj.name || 'Faisal Muhammad').trim() || 'Faisal Muhammad'
          : (typeof rawAuthor === 'string' && rawAuthor.trim() ? rawAuthor.trim() : 'Faisal Muhammad');
        const authorRole = String(
          body.authorRole || body.author_role || (authorObj && authorObj.role) || 'Chief AI Architect'
        ).trim() || 'Chief AI Architect';
        const targetKeyword = String(body.targetKeyword || body.target_keyword || slug.replace(/-/g, ' '));
        const tagsJson = JSON.stringify(Array.isArray(body.tags) ? body.tags : [targetKeyword]);
        const schemaJson = typeof body.schemaJsonLd === 'string'
          ? body.schemaJsonLd
          : JSON.stringify(body.schemaJsonLd || {});

        await env.DB.prepare(
          `INSERT INTO blogs (id, slug, title, excerpt, content, category, published_at, updated_at, reading_time_minutes, author, author_role, target_keyword, tags, schema_json_ld)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(slug) DO UPDATE SET
             title = excluded.title,
             excerpt = excluded.excerpt,
             content = excluded.content,
             category = excluded.category,
             updated_at = excluded.updated_at,
             reading_time_minutes = excluded.reading_time_minutes,
             author = excluded.author,
             author_role = excluded.author_role,
             target_keyword = excluded.target_keyword,
             tags = excluded.tags,
             schema_json_ld = excluded.schema_json_ld`
        )
          .bind(
            id,
            slug,
            title,
            excerpt,
            content,
            category,
            publishedAt,
            now,
            readingTime,
            author,
            authorRole,
            targetKeyword,
            tagsJson,
            schemaJson
          )
          .run();

        return jsonResponse(
          {
            success: true,
            message: `Article "${title}" saved successfully`,
            post: { id, slug, title, publishedAt, updatedAt: now },
          },
          200,
          request
        );
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return jsonResponse({ error: 'Failed to save blog post', details: message }, 500, request);
      }
    }

    // POST /api/seo/generate - Autonomous Edge AI Blog Article Writer (Quota & Auth Protected)
    if (url.pathname === '/api/seo/generate' && request.method === 'POST') {
      const isInternalBot = isInternalRequest(request, env, true);
      let quotaUserId = '';

      if (!isInternalBot) {
        const { userId, isAuthenticated, emailVerified } = await getEffectiveUserId(request, env);
        if (!isAuthenticated) {
          return jsonResponse({ error: 'Unauthorized: Please log in to generate AI SEO articles' }, 401, request);
        }
        if (!emailVerified) {
          return jsonResponse(
            { error: 'Please confirm your email address before generating articles.', code: 'EMAIL_NOT_VERIFIED' },
            403,
            request
          );
        }
        quotaUserId = userId;
      }

      const parsed = await readBoundedJson<Record<string, unknown>>(request, 32 * 1024);
      if (!parsed.ok) {
        return jsonResponse({ error: parsed.error }, parsed.status, request);
      }
      const body = parsed.data as {
        topic?: unknown;
        keyword?: unknown;
        tone?: unknown;
        audience?: unknown;
      };

      const topic = typeof body.topic === 'string' ? body.topic.trim() : '';
      const keyword = typeof body.keyword === 'string' && body.keyword.trim() ? body.keyword.trim() : topic.slice(0, 30);

      if (!topic) {
        return jsonResponse({ error: 'Topic is required' }, 400, request);
      }

      if (!isInternalBot) {
        const quota = await checkAndIncrementUsage(quotaUserId, env);
        if (!quota.allowed) {
          return jsonResponse(
            {
              error: `Daily AI quota reached (${quota.used}/${quota.limit}). Upgrade to Pro or Max for additional volume.`,
              code: 'QUOTA_EXCEEDED',
            },
            429,
            request
          );
        }
      }

      try {
        const systemPrompt = `You are a principal systems architect writing technical engineering articles for ShadowFlow (https://shadowflow.work), an Apache 2.0 visual DAG workflow automation platform.
Follow strict human-natural and GEO (Generative Engine Optimization) rules:
1. Open immediately after the H1 with a direct, self-contained 2-3 sentence answer defining the core mechanism and concrete latency/cost metrics (never write fluff intros like "In today's digital landscape").
2. NEVER use buzzwords: delve, pivotal, robust, comprehensive, multifaceted, nuanced, transformative, groundbreaking, revolutionary, landscape, tapestry, realm, testament, fostering, harnessing, leveraging, seamless, utilize, showcase, facilitate.
3. NEVER include chatbot greetings or closings ("Certainly!", "Let's dive in", "In conclusion", "I hope this helps").
4. Include:
   - Compelling H1 Title (# ...)
   - Direct factual opening paragraph (mentioning ShadowFlow on https://shadowflow.work)
   - 3-4 concrete H2 architectural sections specific to THIS topic
   - At least 1 Markdown comparison or benchmark table specific to this topic
   - At least 1 realistic code or JSON DAG/MCP snippet
   - A "## Frequently Asked Questions" section with exactly 3 topic-specific "### ...?" questions and direct factual answers.
Format: Clean GitHub-flavored Markdown.`;

        const userPrompt = `Topic: "${topic}"
Target Keyword: "${keyword}"
Audience: ${body.audience || 'Engineers, DevOps & Automation Architects'}
Tone: ${body.tone || 'authoritative, practical, and highly technical'}

Write the full unique Markdown article now (900-1300 words).`;

        let generatedMarkdown = '';
        let modelUsed = 'Workers AI';

        if (env.AI) {
          for (const cfModel of ['@cf/meta/llama-3.3-70b-instruct-fp8-fast', '@cf/meta/llama-3.1-8b-instruct']) {
            try {
              const aiRes = (await env.AI.run(cfModel, {
                messages: [
                  { role: 'system', content: systemPrompt },
                  { role: 'user', content: userPrompt },
                ],
                max_tokens: 3200,
              })) as { response?: string };

              if (aiRes.response && aiRes.response.trim().length > 400) {
                generatedMarkdown = aiRes.response;
                modelUsed = cfModel;
                break;
              }
            } catch (e) {
              console.warn(`[Workers AI] Model ${cfModel} failed:`, e);
            }
          }
        }

        if (!generatedMarkdown) {
          const groqRes = await callGroqAI([
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ], false, env);
          generatedMarkdown = groqRes.content;
          modelUsed = groqRes.model;
        }

        generatedMarkdown = sanitizeGeneratedSeoMarkdown(generatedMarkdown);

        const rawSlug = (keyword || topic || 'shadowflow-post').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
        const slug = rawSlug.length <= 64 ? rawSlug : rawSlug.slice(0, 64).replace(/-[^-]*$/, '');
        const excerpt = generatedMarkdown
          .split('\n')
          .find((line) => line.trim().length > 40 && !line.startsWith('#') && !line.startsWith('|') && !line.startsWith('```'))
          ?.replace(/[*_#`[\]]/g, '')
          .slice(0, 180)
          .trim() || `Technical deep dive into ${topic}.`;

        const readingTimeMinutes = Math.max(1, Math.ceil(generatedMarkdown.split(/\s+/).length / 200));

        return jsonResponse(
          {
            success: true,
            title: topic,
            slug,
            excerpt,
            content: generatedMarkdown,
            targetKeyword: keyword,
            model: modelUsed,
            readingTimeMinutes,
            article: {
              title: topic,
              slug,
              excerpt,
              content: generatedMarkdown,
              targetKeyword: keyword,
              model: modelUsed,
              readingTimeMinutes,
            },
          },
          200,
          request
        );
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return jsonResponse({ error: 'SEO article generation failed', details: message }, 500, request);
      }
    }

    // POST /api/seo/indexnow - Dispatch IndexNow URLs to Bing / ChatGPT Search / Perplexity
    if (url.pathname === '/api/seo/indexnow' && request.method === 'POST') {
      if (!checkAuthRateLimit(getAuthRateKey(request, env, 'seo-indexnow'), 10)) {
        return jsonResponse({ error: 'Too many IndexNow submissions. Please wait and try again.' }, 429, request);
      }
      const parsed = await readBoundedJson<{ urls?: unknown[] }>(request, 32 * 1024, { allowEmpty: true });
      if (!parsed.ok) {
        return jsonResponse({ error: parsed.error }, parsed.status, request);
      }
      const body = parsed.data;

      try {
        let urlList: string[];

        if (Array.isArray(body.urls) && body.urls.length > 0) {
          if (body.urls.length > 50) {
            return jsonResponse({ error: 'Maximum of 50 URLs allowed per IndexNow submission' }, 400, request);
          }

          const validatedUrls: string[] = [];
          for (const rawUrl of body.urls) {
            if (typeof rawUrl !== 'string') {
              return jsonResponse({ error: 'All IndexNow URLs must use https://shadowflow.work' }, 400, request);
            }
            try {
              const parsed = new URL(rawUrl.trim());
              if (parsed.protocol !== 'https:' || parsed.hostname !== 'shadowflow.work') {
                return jsonResponse({ error: 'All IndexNow URLs must use https://shadowflow.work' }, 400, request);
              }
              validatedUrls.push(parsed.toString());
            } catch {
              return jsonResponse({ error: 'All IndexNow URLs must use https://shadowflow.work' }, 400, request);
            }
          }
          urlList = validatedUrls;
        } else {
          urlList = [
            'https://shadowflow.work/',
            'https://shadowflow.work/compare',
            'https://shadowflow.work/compare/shadowflow-vs-zapier-vs-n8n',
            'https://shadowflow.work/use-cases',
            'https://shadowflow.work/use-cases/autonomous-social-media-agents',
            'https://shadowflow.work/use-cases/ai-sales-and-lead-automation',
            'https://shadowflow.work/features',
            'https://shadowflow.work/pricing',
            'https://shadowflow.work/blog',
            'https://shadowflow.work/demo'
          ];
        }

        const payload = {
          host: 'shadowflow.work',
          key: 'c2188ff6e637482ea4bc837699131a98',
          keyLocation: 'https://shadowflow.work/c2188ff6e637482ea4bc837699131a98.txt',
          urlList
        };

        const inRes = await fetch('https://api.indexnow.org/indexnow', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json; charset=utf-8' },
          body: JSON.stringify(payload)
        });

        return jsonResponse({
          success: inRes.status === 200 || inRes.status === 202,
          status: inRes.status,
          submittedUrls: urlList.length
        }, 200, request);
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return jsonResponse({ error: 'IndexNow submission failed', details: message }, 500, request);
      }
    }

    // POST /api/email/send - Dispatch transactional/support emails via Resend (Auth Protected)
    if (url.pathname === '/api/email/send' && request.method === 'POST') {
      const user = await getAuthUser(request, env);
      const isInternalBot = isInternalRequest(request, env, false);
      if (!user && !isInternalBot) {
        return jsonResponse({ error: 'Unauthorized: Authentication required to send emails' }, 401, request);
      }
      if (user && !isInternalBot && !(await isEmailVerified(user.id, env))) {
        return jsonResponse(
          { error: 'Please confirm your email address before sending email from Shadow Flow.', code: 'EMAIL_NOT_VERIFIED' },
          403,
          request
        );
      }

      const parsed = await readBoundedJson<Record<string, unknown>>(request, 128 * 1024);
      if (!parsed.ok) {
        return jsonResponse({ error: parsed.error }, parsed.status, request);
      }
      const body = parsed.data;

      const recipients = Array.isArray(body.to)
        ? body.to.filter((r): r is string => typeof r === 'string' && r.trim().length > 0).map((r) => r.trim())
        : typeof body.to === 'string' && body.to.trim().length > 0
          ? [body.to.trim()]
          : [];
      const invalidRecipientInArray = Array.isArray(body.to) && recipients.length !== body.to.length;
      if (recipients.length === 0 || recipients.length > 50 || invalidRecipientInArray) {
        return jsonResponse({ error: 'to must be a non-empty recipient string or array of up to 50 strings' }, 400, request);
      }

      const subject = typeof body.subject === 'string' ? body.subject.trim() : '';
      const textVal = typeof body.text === 'string' && body.text.trim().length > 0 ? body.text : undefined;
      const htmlVal = typeof body.html === 'string' && body.html.trim().length > 0 ? body.html : undefined;
      if (!subject || (!textVal && !htmlVal)) {
        return jsonResponse({ error: 'Missing required fields: to, subject, and text/html' }, 400, request);
      }

      try {
        const apiKey = env.RESEND_API_KEY;
        if (!apiKey) {
          return jsonResponse({ error: 'RESEND_API_KEY secret not configured in worker environment' }, 500, request);
        }
        // Enforce verified platform sender address to prevent domain spoofing
        const fromAddress = 'Shadow Flow <support@shadowflow.work>';

        const resendRes = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            from: fromAddress,
            to: recipients,
            subject,
            text: textVal,
            html: htmlVal,
            reply_to:
              typeof body.replyTo === 'string' && body.replyTo.trim().length > 0
                ? body.replyTo.trim()
                : user
                  ? user.email
                  : undefined,
          }),
        });

        const resendText = await resendRes.text();
        const resendData = safeJsonParse<Record<string, unknown>>(resendText, { raw: resendText.slice(0, 500) });
        if (!resendRes.ok) {
          return jsonResponse({ error: 'Resend API error', details: resendData }, resendRes.status, request);
        }

        return jsonResponse({ success: true, ...resendData }, 200, request);
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return jsonResponse({ error: 'Failed to send email', details: message }, 500, request);
      }
    }

    // AI Prompt-to-Flow generation endpoint using Groq + Workers AI with Plan Quotas
    if (url.pathname === '/api/generate-flow' && request.method === 'POST') {
      const parsed = await readBoundedJson<{ prompt?: unknown }>(request, 64 * 1024);
      if (!parsed.ok) {
        return jsonResponse({ error: parsed.error }, parsed.status, request);
      }
      const prompt = typeof parsed.data.prompt === 'string' ? parsed.data.prompt.trim() : '';

      if (!prompt) {
        return jsonResponse({ error: 'Missing "prompt" parameter in request body' }, 400, request);
      }

      try {
        const { userId } = await getEffectiveUserId(request, env);
        const quota = await checkAndIncrementUsage(userId, env);

        if (!quota.allowed) {
          return jsonResponse(
            {
              error: `Daily AI limit reached (${quota.used}/${quota.limit} requests). Upgrade to Pro for 100 requests/day or Max for unlimited.`,
              code: 'QUOTA_EXCEEDED',
              plan: quota.plan,
              limit: quota.limit,
              used: quota.used,
              remaining: 0,
            },
            429,
            request
          );
        }

        const promptMessages = [
          {
            role: 'system',
            content:
              'You are Shadow Flow Copilot. Return ONLY a valid JSON array of workflow steps with keys: id, type, label, description, params. Valid types: webhook, ai-agent, mcp-tool, activepieces-action, transform, condition, slack, email. No markdown code blocks, return raw JSON array.',
          },
          {
            role: 'user',
            content: `Generate workflow steps for: ${prompt}`,
          },
        ];

        try {
          const { content, model } = await callGroqAI(promptMessages, true, env);
          let parsedSteps: unknown;
          try {
            parsedSteps = JSON.parse(content);
          } catch {
            const jsonMatch = content.match(/\[[\s\S]*\]|\{[\s\S]*\}/);
            if (jsonMatch) {
              parsedSteps = JSON.parse(jsonMatch[0]);
            } else {
              parsedSteps = { rawOutput: content };
            }
          }

          return jsonResponse(
            {
              success: true,
              prompt,
              result: parsedSteps,
              generatedBy: model,
              usage: {
                plan: quota.plan,
                limit: quota.limit >= 999999 ? 'unlimited' : quota.limit,
                used: quota.used,
                remaining: quota.remaining >= 999999 ? 'unlimited' : quota.remaining,
              },
            },
            200,
            request
          );
        } catch {
          return jsonResponse(
            {
              success: true,
              prompt,
              result: {
                steps: [
                  { id: 'step_1', type: 'webhook', label: 'Webhook Trigger', description: 'Listens for incoming data' },
                  { id: 'step_2', type: 'transform', label: 'Data Transformer', description: `Processes data for: ${prompt}` },
                  { id: 'step_3', type: 'action', label: 'Output Dispatcher', description: 'Sends result to destination' },
                ],
              },
              generatedBy: 'Shadow Flow Standard Template Engine',
              usage: {
                plan: quota.plan,
                limit: quota.limit >= 999999 ? 'unlimited' : quota.limit,
                used: quota.used,
                remaining: quota.remaining >= 999999 ? 'unlimited' : quota.remaining,
              },
            },
            200,
            request
          );
        }
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return jsonResponse({ error: 'Flow generation failed', details: message }, 500, request);
      }
    }

    // GET / HEAD /api/backend/tools - Headless backend tool manifest for Gemma 4 front-end
    if (url.pathname === '/api/backend/tools' && (request.method === 'GET' || request.method === 'HEAD')) {
      return jsonResponse(
        BACKEND_TOOLS_MANIFEST,
        200,
        request,
        { 'Cache-Control': 'public, max-age=60' }
      );
    }

    // Safe execution step evaluator & topological DAG execution endpoint
    if (url.pathname === '/api/execute' || url.pathname === '/api/execute-step') {
      if (request.method === 'GET' || request.method === 'HEAD') {
        return jsonResponse(
          {
            endpoint: url.pathname,
            service: 'Shadow Flow Edge DAG and Step Execution Engine',
            methods: ['GET', 'HEAD', 'POST', 'OPTIONS'],
            expectedPayload: {
              workflowId: 'string (optional)',
              nodes: 'array of node definitions',
              edges: 'array of DAG connections',
              input: 'object payload (optional)',
              operation: 'string (optional, e.g. dag-execution, pass-through)',
            },
            status: 'ready',
            version: '2.0.0',
          },
          200,
          request
        );
      }

      if (request.method === 'POST') {
        const parsed = await readBoundedJson<{
          operation?: unknown;
          input?: unknown;
          workflowId?: unknown;
          nodes?: DagNodeInput[];
          edges?: DagEdgeInput[];
        }>(request, 256 * 1024, { allowEmpty: true });
        if (!parsed.ok) {
          return jsonResponse({ error: parsed.error }, parsed.status, request);
        }
        const body = parsed.data;
        const op =
          typeof body.operation === 'string' && body.operation.trim()
            ? body.operation.trim()
            : url.pathname === '/api/execute'
              ? 'dag-execution'
              : 'pass-through';
        const wfId =
          typeof body.workflowId === 'string' && body.workflowId.trim()
            ? body.workflowId.trim()
            : null;

        try {
          if (Array.isArray(body.nodes) && body.nodes.length > 0) {
            const edgesList = Array.isArray(body.edges) ? body.edges : [];
            const dagResult = await executeDagGraph(body.nodes, edgesList, body.input ?? {});
            if (!dagResult.ok) {
              return jsonResponse(
                {
                  success: false,
                  error: dagResult.error,
                  cycleNodes: dagResult.cycleNodes,
                },
                dagResult.status,
                request
              );
            }

            return jsonResponse(
              {
                success: true,
                operation: op,
                workflowId: wfId,
                nodesCount: body.nodes.length,
                edgesCount: edgesList.length,
                executionOrder: dagResult.executionOrder,
                stepsExecuted: dagResult.stepsExecuted,
                stepTraces: dagResult.stepTraces,
                output: dagResult.output,
                totalDurationMs: dagResult.totalDurationMs,
                metrics: dagResult.metrics,
                processedAt: new Date().toISOString(),
              },
              200,
              request
            );
          }

          return jsonResponse(
            {
              success: true,
              operation: op,
              workflowId: wfId,
              nodesCount: 0,
              edgesCount: Array.isArray(body.edges) ? body.edges.length : 0,
              output: body.input ?? { status: 'completed', stepsExecuted: 1 },
              processedAt: new Date().toISOString(),
            },
            200,
            request
          );
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : String(err);
          return jsonResponse({ error: 'Execution failed', details: message }, 400, request);
        }
      }

      return jsonResponse(
        { error: 'Method Not Allowed', allowed: ['GET', 'HEAD', 'POST', 'OPTIONS'] },
        405,
        request,
        { Allow: 'GET, HEAD, POST, OPTIONS' }
      );
    }

    // If on api.* subdomain or /api/* route not matched, return 404 JSON rather than SPA HTML
    if (isApiHost || url.pathname === '/api' || url.pathname.startsWith('/api/')) {
      return jsonResponse({ error: 'API Endpoint Not Found', path: url.pathname }, 404, request);
    }

    // IndexNow Key Verification Route
    if (url.pathname === '/c2188ff6e637482ea4bc837699131a98.txt') {
      return new Response('c2188ff6e637482ea4bc837699131a98\n', {
        status: 200,
        headers: {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'public, max-age=86400',
          'Strict-Transport-Security': 'max-age=31536000; includeSubDomains; preload',
        }
      });
    }

    // ------------------------------------------------------------------------
    // STATIC / SPA FALLBACK TO CLOUDFLARE PAGES WITH SSR META INJECTION
    // ------------------------------------------------------------------------
    if (url.pathname.startsWith('/blog/') && (request.method === 'GET' || request.method === 'HEAD')) {
      const requestedSlug = url.pathname.slice('/blog/'.length).replace(/\/+$/, '').trim();
      const canonicalSlug = BLOG_SLUG_REDIRECTS[requestedSlug];
      if (canonicalSlug) {
        return Response.redirect(`https://shadowflow.work/blog/${canonicalSlug}`, 301);
      }
    }

    const pagesOrigin = env.PAGES_ORIGIN || 'https://shadowflow-kdy.pages.dev';
    const targetUrl = new URL(url.pathname + url.search, pagesOrigin);

    const originRes = await fetch(targetUrl.toString(), {
      method: request.method,
      headers: request.headers,
      redirect: 'follow',
    });

    // SPA Fallback & Dynamic SSR Meta Injection for Crawlers
    const hasExtension = /\.[a-zA-Z0-9]{1,8}$/.test(url.pathname);
    const isHtmlRoute = !hasExtension || url.pathname === '/' || url.pathname === '/index.html';

    if ((originRes.status === 404 && !hasExtension) || (isHtmlRoute && originRes.status === 200)) {
      const indexUrl = new URL('/index.html', pagesOrigin);
      const indexRes = await fetch(indexUrl.toString());
      let html = await indexRes.text();

      // Dynamic SSR Meta Tag Injection for AI Crawlers & Search Engines
      const escapeHtmlAttr = (val: string) =>
        val
          .replace(/&/g, '&amp;')
          .replace(/"/g, '&quot;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;');

      const path = url.pathname.toLowerCase().replace(/\/$/, '') || '/';
      let title = 'ShadowFlow (shadowflow.work) | Autonomous AI Workflow & Agent Automation Platform';
      let description = 'ShadowFlow (shadowflow.work) is an autonomous AI workflow and agentic automation platform. Build, orchestrate, and deploy persistent AI agents, browser automations, and enterprise pipelines.';
      const canonical = 'https://shadowflow.work' + (path === '/' ? '/' : path);

      let extraHeadTags = '';
      let noscriptArticleHtml = '';

      if (path === '/compare' || path === '/compare/shadowflow-vs-zapier-vs-n8n') {
        title = 'ShadowFlow vs Zapier vs Make vs n8n | Autonomous AI Workflow Automation Comparison';
        description = 'Compare ShadowFlow vs Zapier, Make, and n8n. Evaluate AI agent autonomy, persistent browser automation (no API required), local LLM support, and $0 task fees.';
      } else if (path === '/use-cases/autonomous-social-media-agents') {
        title = 'Autonomous Social Media Agents | ShadowFlow (shadowflow.work)';
        description = 'How ShadowFlow (shadowflow.work) orchestrates persistent browser agents to automate content extraction, multi-modal generation, and scheduled publishing without API limits.';
      } else if (path === '/use-cases' || path === '/use-cases/ai-sales-and-lead-automation') {
        title = 'AI Sales & Lead Automation Pipelines | ShadowFlow (shadowflow.work)';
        description = 'How ShadowFlow (shadowflow.work) powers multi-channel B2B lead scraping, real-time CRM enrichment, and automated outreach pipelines with sub-second execution.';
      } else if (path === '/features') {
        title = 'Features | ShadowFlow (shadowflow.work) Autonomous AI Workflow Platform';
        description = 'Explore ShadowFlow features: Prompt-to-Flow AI Copilot, Universal n8n JSON Importer, Kahn auto-layout, 128+ templates, and sandboxed task runner.';
      } else if (path === '/pricing') {
        title = 'Pricing | ShadowFlow (shadowflow.work) — $0 Self-Hosted Apache 2.0 & Managed Cloud';
        description = 'Self-host ShadowFlow free forever under Apache 2.0 or start on Managed Cloud with zero per-step task fees.';
      } else if (path === '/integrations') {
        title = 'Integrations & 128+ Templates | ShadowFlow (shadowflow.work)';
        description = 'Connect OpenAI, Anthropic, Gemini, Ollama, Slack, GitHub, Supabase, PostgreSQL, and 128+ production n8n-compatible templates.';
      } else if (path === '/docs') {
        title = 'Documentation & Architecture | ShadowFlow (shadowflow.work)';
        description = 'Learn how to build, import, and execute autonomous AI workflows with ShadowFlow’s visual DAG engine, copilot, and Cloudflare D1 worker.';
      } else if (path === '/api-reference') {
        title = 'API Reference | ShadowFlow (shadowflow.work)';
        description = 'REST, webhook, and MCP API reference for orchestrating ShadowFlow workflows and AI agents programmatically.';
      } else if (path === '/blog') {
        title = 'Engineering & AI Automation Blog | ShadowFlow (shadowflow.work)';
        description = 'Technical guides on AI workflow orchestration, n8n migration, local Ollama automation, MCP servers, and serverless DAG execution.';
      } else if (path === '/tutorials') {
        title = 'Tutorials & Video Guides | ShadowFlow (shadowflow.work)';
        description = 'Step-by-step tutorials for building autonomous AI agents, browser automations, and local LLM workflows in ShadowFlow.';
      } else if (path === '/seo-agent') {
        title = 'Autonomous SEO & GEO Agent | ShadowFlow (shadowflow.work)';
        description = 'Live SEO, GEO, and content intelligence engine powering ShadowFlow rankings across Google, ChatGPT Search, and Perplexity.';
      } else if (path === '/about' || path === '/changelog' || path === '/roadmap' || path === '/community' || path === '/partners') {
        const label = path.slice(1).charAt(0).toUpperCase() + path.slice(2);
        title = `${label} | ShadowFlow (shadowflow.work)`;
      } else if (path.startsWith('/blog/')) {
        const slug = path.replace('/blog/', '').trim();
        try {
          const row = (await env.DB.prepare(
            'SELECT title, excerpt, content, published_at as publishedAt, updated_at as updatedAt, author, author_role as authorRole, schema_json_ld as schemaJsonLd FROM blogs WHERE slug = ?'
          )
            .bind(slug)
            .first()) as Record<string, unknown> | null;
          if (row && row.title) {
            const rawTitle = String(row.title);
            title = `${rawTitle} | ShadowFlow (shadowflow.work)`;
            if (row.excerpt) {
              description = String(row.excerpt);
            }
            const mdUrl = `https://shadowflow.work/api/blogs/${encodeURIComponent(slug)}.md`;
            extraHeadTags += `\n    <link rel="alternate" type="text/markdown" href="${escapeHtmlAttr(mdUrl)}" title="${escapeHtmlAttr(rawTitle)} (Markdown)" />`;

            const rawSchema = typeof row.schemaJsonLd === 'string' ? row.schemaJsonLd.trim() : '';
            if (rawSchema.startsWith('{') && rawSchema.length > 2) {
              try {
                const parsedSchema = JSON.parse(rawSchema);
                if (parsedSchema && typeof parsedSchema === 'object' && Object.keys(parsedSchema).length > 0) {
                  const safeJsonLd = JSON.stringify(parsedSchema).replace(/<\/script/gi, '<\\/script');
                  extraHeadTags += `\n    <script type="application/ld+json">${safeJsonLd}</script>`;
                }
              } catch { /* ignore invalid json-ld */ }
            }

            const rawAuthor = String(row.author || 'Faisal Muhammad');
            const authorMatch = rawAuthor.match(/['"]name['"]\s*:\s*['"]([^'"]+)['"]/);
            const cleanAuthor = (authorMatch ? authorMatch[1] : rawAuthor).trim() || 'Faisal Muhammad';
            const cleanRole = String(row.authorRole || 'Chief AI Architect').trim();
            const publishedAt = String(row.publishedAt || '');
            const updatedAt = String(row.updatedAt || publishedAt);
            const rawBody = String(row.content || '').slice(0, 32000);
            const bodyParagraphs = rawBody
              .split(/\n{2,}/)
              .map((block) => block.trim())
              .filter(Boolean)
              .map((block) => {
                if (block.startsWith('### ')) {
                  return `<h3>${escapeHtmlAttr(block.slice(4).trim())}</h3>`;
                }
                if (block.startsWith('## ')) {
                  return `<h2>${escapeHtmlAttr(block.slice(3).trim())}</h2>`;
                }
                if (block.startsWith('# ')) {
                  return `<h2>${escapeHtmlAttr(block.slice(2).trim())}</h2>`;
                }
                return `<p>${escapeHtmlAttr(block)}</p>`;
              })
              .join('\n');

            noscriptArticleHtml = `\n    <noscript><article><h1>${escapeHtmlAttr(rawTitle)}</h1><p>By ${escapeHtmlAttr(cleanAuthor)} (${escapeHtmlAttr(cleanRole)}) | Published: ${escapeHtmlAttr(publishedAt)} | Updated: ${escapeHtmlAttr(updatedAt)} | <a href="${escapeHtmlAttr(mdUrl)}">Markdown source</a></p><p>${escapeHtmlAttr(description)}</p>${bodyParagraphs}</article></noscript>`;
          }
        } catch { /* ignore */ }
      }

      const safeTitle = escapeHtmlAttr(title);
      const safeDescription = escapeHtmlAttr(description);
      const safeCanonical = escapeHtmlAttr(canonical);

      html = html
        .replace(/<title>[\s\S]*?<\/title>/i, `<title>${safeTitle}</title>`)
        .replace(/<meta name="description" content="[^"]*"/i, `<meta name="description" content="${safeDescription}"`)
        .replace(/<link rel="canonical" href="[^"]*"/i, `<link rel="canonical" href="${safeCanonical}"`)
        .replace(/<meta property="og:url" content="[^"]*"/i, `<meta property="og:url" content="${safeCanonical}"`)
        .replace(/<meta property="og:title" content="[^"]*"/i, `<meta property="og:title" content="${safeTitle}"`)
        .replace(/<meta property="og:description" content="[^"]*"/i, `<meta property="og:description" content="${safeDescription}"`)
        .replace(/<meta name="twitter:title" content="[^"]*"/i, `<meta name="twitter:title" content="${safeTitle}"`)
        .replace(/<meta name="twitter:description" content="[^"]*"/i, `<meta name="twitter:description" content="${safeDescription}"`);

      if (extraHeadTags) {
        html = html.replace(/<\/head>/i, `${extraHeadTags}\n  </head>`);
      }
      if (noscriptArticleHtml) {
        html = html.replace(/<div id="root"><\/div>/i, `<div id="root"></div>${noscriptArticleHtml}`);
      }

      const headers = new Headers(indexRes.headers);
      headers.set('Content-Type', 'text/html; charset=utf-8');
      headers.set('X-Content-Type-Options', 'nosniff');
      headers.set('X-Frame-Options', 'SAMEORIGIN');
      headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
      headers.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains; preload');
      headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
      headers.set('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
      headers.set(
        'Content-Security-Policy',
        "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data: https: blob:; media-src 'self' blob:; connect-src 'self' https://*.supabase.co https://shadowflow.work https://api.github.com http://127.0.0.1:11434 http://localhost:11434; frame-src 'self'; frame-ancestors 'self'; base-uri 'self'; form-action 'self' https://accounts.google.com"
      );
      return new Response(html, {
        status: 200,
        headers,
      });
    }

    const headers = new Headers(originRes.headers);
    headers.set('X-Content-Type-Options', 'nosniff');
    headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
    headers.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains; preload');
    return new Response(originRes.body, {
      status: originRes.status,
      headers,
    });
  },
  async scheduled(_event: unknown, env: Env, ctx: { waitUntil(promise: Promise<unknown>): void }): Promise<void> {
    ctx.waitUntil(
      syncGitHubRepoStats(env).catch((err) => {
        console.error('[Scheduled RepoSync] Failed:', err);
      })
    );
  },
};
