import { create } from 'zustand';
import { NativeModules, Platform, Alert } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import type { CliArtifact, CliCapabilities, CliModelCapability, CliWorkerInfo } from '@cloud-agent/cli-interface';
import { mobileP2P, ConnectionState, DaemonStatusResult } from '../lib/p2p-client';
import { networkMonitor } from '../lib/network';
import {
  requestNotificationPermission,
  notifyTurnComplete,
  notifyApprovalRequired,
  notifyTurnError,
  registerForPushNotificationsAsync,
  triggerGatewayTestPush,
  getPushRegistrationState,
  emitInAppNotification,
  scheduleNotification,
  ensureNotificationChannelsAsync,
  setNotificationPreferences,
  getNotificationPreferences,
} from '../lib/notifications';

function getDefaultHost(): string {
  if (Platform.OS === 'web') {
    return typeof window !== 'undefined' && window.location.hostname
      ? window.location.hostname
      : 'localhost';
  }
  const scriptURL = NativeModules.SourceCode?.scriptURL;
  if (scriptURL) {
    const match = scriptURL.match(/^https?:\/\/([^:/]+)/);
    if (match && match[1]) {
      return match[1];
    }
  }
  return '192.168.1.10';
}

export function normalizeTextPayload(val: unknown): string {
  if (typeof val === 'string') return val;
  if (val === null || val === undefined) return '';
  if (typeof val === 'object') {
    if ('text' in (val as Record<string, unknown>) && typeof (val as any).text === 'string') return (val as any).text;
    if ('summary' in (val as Record<string, unknown>) && typeof (val as any).summary === 'string') return (val as any).summary;
    if ('content' in (val as Record<string, unknown>) && typeof (val as any).content === 'string') return (val as any).content;
    if (Array.isArray(val)) {
      return val.map(normalizeTextPayload).filter(Boolean).join('\n');
    }
    try {
      return JSON.stringify(val);
    } catch {
      return String(val);
    }
  }
  return String(val);
}

const defaultHost = getDefaultHost();
let activeSubscriptionSessionId: string | null = null;
let hasInitializedGlobalListeners = false;

const STORAGE_KEY_TOKEN = 'cloud_agent_token';
const STORAGE_KEY_USER = 'cloud_agent_user';
const STORAGE_KEY_API = 'cloud_agent_api_url';
const STORAGE_KEY_GATEWAY = 'cloud_agent_gateway_url';
const STORAGE_KEY_TERMINAL_HISTORY = 'cloud_agent_terminal_history';
const STORAGE_KEY_SELECTED_CLI = 'cloud_agent_selected_cli';

async function getStorageItem(key: string): Promise<string | null> {
  try {
    if (Platform.OS === 'web' && typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage.getItem(key);
    }
    return await AsyncStorage.getItem(key);
  } catch {
    return null;
  }
}

async function setStorageItem(key: string, value: string): Promise<void> {
  try {
    if (Platform.OS === 'web' && typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(key, value);
    }
    await AsyncStorage.setItem(key, value);
  } catch {
    // ignore
  }
}

async function removeStorageItem(key: string): Promise<void> {
  try {
    if (Platform.OS === 'web' && typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.removeItem(key);
    }
    await AsyncStorage.removeItem(key);
  } catch {
    // ignore
  }
}

function getStoredUrlSync(key: string): string | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage.getItem(key);
    }
  } catch {
    // ignore
  }
  return null;
}

function generateSessionId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

const envApiUrl = process.env.EXPO_PUBLIC_API_URL;
const envGatewayUrl = process.env.EXPO_PUBLIC_GATEWAY_URL;

export const DEFAULT_DEPLOYED_GATEWAY_URL = 'https://gateway.cloud-agent.abhishekjangid.xyz';

export function isLocalhostOrLegacy(url: string | null | undefined): boolean {
  if (!url || !url.trim()) return true;
  const clean = url.trim().toLowerCase();
  return (
    clean.includes('localhost') ||
    clean.includes('127.0.0.1') ||
    clean.includes('10.0.2.2') ||
    clean.includes('192.168.') ||
    clean.includes('10.0.') ||
    clean.includes(':8080') ||
    clean.includes(':8000') ||
    clean.includes('onrender.com') ||
    clean.includes('ngrok-free.dev')
  );
}

export function resolveInitialApiUrl(): string {
  const stored = getStoredUrlSync(STORAGE_KEY_API);
  if (stored && stored.trim() && !isLocalhostOrLegacy(stored)) {
    return stored.trim();
  }
  if (envApiUrl && envApiUrl.trim() && !isLocalhostOrLegacy(envApiUrl)) {
    return envApiUrl.trim();
  }
  return DEFAULT_DEPLOYED_GATEWAY_URL;
}

export function resolveInitialGatewayUrl(): string {
  const stored = getStoredUrlSync(STORAGE_KEY_GATEWAY);
  if (stored && stored.trim() && !isLocalhostOrLegacy(stored)) {
    return stored.trim();
  }
  if (envGatewayUrl && envGatewayUrl.trim() && !isLocalhostOrLegacy(envGatewayUrl)) {
    return envGatewayUrl.trim();
  }
  return DEFAULT_DEPLOYED_GATEWAY_URL;
}

export interface EndpointTestResult {
  apiOk: boolean;
  apiLatencyMs?: number;
  apiError?: string;
  gatewayOk: boolean;
  gatewayLatencyMs?: number;
  connectedDaemons?: number;
  gatewayError?: string;
}

export interface MachineInfo {
  machineId: string;
  name: string;
  platform: string;
  arch: string;
  isOnline: boolean;
  status: string;
}

export interface RealSessionItem {
  id: string;
  title: string;
  workspacePath: string;
  workspaceName: string;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
  model?: string;
  status?: string;
  pinned?: boolean;
}

export interface DaemonFileNode {
  id: string;
  name: string;
  path: string;
  type: 'file' | 'directory';
  children?: DaemonFileNode[];
  size?: number;
}

export interface RealMessageItem {
  id?: string;
  role: 'user' | 'assistant' | 'system' | 'tool';
  content: string;
  timestamp: string;
  reasoning?: string;
  attachments?: Array<{
    name: string;
    path: string;
    uri?: string;
    mimeType?: string;
    size?: number;
  }>;
  toolCalls?: Array<{
    id: string;
    name: string;
    arguments: any;
    result?: any;
    error?: any;
    status?: 'running' | 'success' | 'error';
    duration?: string;
  }>;
  toolCallId?: string;
}

export type ReasoningEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra';
export type ExecutionMode = 'auto' | 'plan' | 'accept-edits';
export type SandboxPolicy = 'read-only' | 'workspace-write' | 'danger-full-access';

export interface SessionConfig {
  model: string;
  effort: ReasoningEffort;
  mode: ExecutionMode;
  dangerouslySkipPermissions?: boolean;
  search?: boolean;
  worktree?: boolean;
  sandbox?: SandboxPolicy;
}

export interface ApprovalRequest {
  id: string;
  sessionId?: string;
  tool: string;
  command: string;
  description: string;
  justification?: string;
  requestedAt: string;
  targetNode: string;
  caller: string;
  riskLevel: 'high' | 'medium' | 'low';
}

export interface KnownWorkspaceItem {
  path: string;
  name: string;
  lastUsed?: string;
}

export interface UserProfile {
  id: string;
  name: string;
  email: string;
  avatarUrl?: string;
}

export interface DirectoryBrowseResult {
  currentPath: string;
  parentPath: string | null;
  homePath: string;
  dirs: Array<{ name: string; fullPath: string }>;
  drives?: string[];
}

export interface TerminalOutputLine {
  id: string;
  text: string;
  stream: 'stdout' | 'stderr' | 'info';
  timestamp: string;
}

export interface AutoHealerProposal {
  incidentId: string;
  title: string;
  description: string;
  source: 'github' | 'sentry' | 'simulator';
  branchName: string;
  diff: string;
  testCommand: string;
  testOutput: string;
  testsPassed: boolean;
  createdAt: string;
  status: 'pending_review' | 'approved' | 'discarded';
  url?: string;
}

export interface AutoPrReviewReport {
  prNumber: number;
  prTitle: string;
  author: string;
  baseBranch: string;
  headBranch: string;
  verdict: 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT';
  summary: string;
  securityRisks: string[];
  lineComments: Array<{ file: string; line: number; comment: string; suggestion?: string }>;
  fullMarkdown: string;
  createdAt: string;
  status: 'pending_review' | 'posted' | 'discarded';
}

export interface GithubAuthStatus {
  authenticated: boolean;
  source?: 'token' | 'cli' | 'none';
  username?: string;
  name?: string;
  email?: string;
  avatarUrl?: string;
  scopes?: string;
  error?: string;
  message?: string;
  gitUserName?: string;
  gitUserEmail?: string;
  gitCredentialHelper?: string;
  hasGhCli?: boolean;
  ghCliAuthenticated?: boolean;
}

export interface GithubConfigureParams {
  token: string;
  userName?: string;
  email?: string;
  configureGitCredentials?: boolean;
}

export interface GithubTestResult {
  success: boolean;
  githubApiOk: boolean;
  username?: string;
  scopes?: string;
  rateLimitRemaining?: string;
  gitInstalled: boolean;
  gitVersion?: string;
  gitUserName?: string;
  gitUserEmail?: string;
  credentialHelper?: string;
  message: string;
  error?: string;
}

export const DEFAULT_ANTIGRAVITY_CAPABILITIES: CliCapabilities = {
  cliId: 'antigravity',
  displayName: 'Google Antigravity',
  supportedModes: ['auto', 'plan', 'accept-edits'],
  defaultMode: 'auto',
  supportsEffort: true,
  supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
  defaultEffort: 'high',
  allowFileUpload: true,
  supportsWebSearch: false,
  supportsWorktree: false,
  supportsSandboxPolicies: false,
  supportsArtifacts: true,
  permissions: {
    supportsHeadlessHitl: false,
    requiresBypassInHeadless: true,
    bypassFlagName: '--dangerously-skip-permissions',
    warningMessage:
      'Google Antigravity in headless daemon mode requires auto-approval to prevent background workers from freezing on unhandled interactive confirmation prompts.',
    defaultAutoApprove: true,
  },
  models: {
    supportsDynamicDiscovery: true,
    fallbackModels: [
      {
        id: 'gemini-3.8-flash-high',
        name: 'Gemini 3.8 Flash (High)',
        description: 'Recommended default: high speed, deep coding comprehension',
        provider: 'Google',
        supportsEffort: true,
        supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
        isDefault: true,
      },
      {
        id: 'gemini-3.8-flash-medium',
        name: 'Gemini 3.8 Flash (Medium)',
        description: 'Balanced reasoning for quick edits and queries',
        provider: 'Google',
        supportsEffort: true,
        supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
      },
      {
        id: 'gemini-3.8-flash-low',
        name: 'Gemini 3.8 Flash (Low)',
        description: 'Lowest latency and token usage for rapid tasks',
        provider: 'Google',
        supportsEffort: true,
        supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
      },
      {
        id: 'claude-sonnet-4-6',
        name: 'Claude Sonnet 4.6 (Thinking)',
        description: 'Extended chain-of-thought and architectural planning',
        provider: 'Anthropic',
        supportsEffort: true,
        supportedEffortLevels: ['low', 'medium', 'high', 'max'],
      },
      {
        id: 'claude-opus-4-6-thinking',
        name: 'Claude Opus 4.6 (Thinking)',
        description: 'Maximum depth reasoning for complex refactoring',
        provider: 'Anthropic',
        supportsEffort: true,
        supportedEffortLevels: ['low', 'medium', 'high', 'max'],
      },
      {
        id: 'gpt-oss-120b-medium',
        name: 'GPT-OSS 120B (Medium)',
        description: 'Open weights model running locally/hybrid',
        provider: 'OSS',
        supportsEffort: false,
      },
    ],
  },
};

export const DEFAULT_CODEX_CAPABILITIES: CliCapabilities = {
  cliId: 'codex',
  displayName: 'OpenAI Codex',
  supportedModes: ['auto', 'plan'],
  defaultMode: 'auto',
  supportsEffort: true,
  supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
  defaultEffort: 'medium',
  allowFileUpload: true,
  supportsWebSearch: false,
  supportsWorktree: true,
  supportsSandboxPolicies: true,
  supportedSandboxPolicies: ['read-only', 'workspace-write', 'danger-full-access'],
  supportsArtifacts: false,
  permissions: {
    supportsHeadlessHitl: false,
    requiresBypassInHeadless: true,
    bypassFlagName: '--dangerously-bypass-approvals-and-sandbox',
    warningMessage:
      'OpenAI Codex in headless daemon mode requires auto-approval to prevent background workers from freezing on unhandled interactive confirmation prompts.',
    defaultAutoApprove: true,
  },
  models: {
    supportsDynamicDiscovery: true,
    fallbackModels: [
      {
        id: 'gpt-5.6-luna',
        name: 'GPT-5.6-Luna',
        description: 'Default: Flagship agentic coding and deep reasoning model',
        provider: 'OpenAI',
        supportsEffort: true,
        supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
        defaultEffort: 'medium',
        contextWindow: 272000,
        maxContextWindow: 872000,
        supportsSearch: false,
        inputModalities: ['text', 'image'],
        isDefault: true,
      },
      {
        id: 'gpt-6-luna',
        name: 'GPT-6-Luna',
        description: 'Next-generation deep architectural reasoning agent',
        provider: 'OpenAI',
        supportsEffort: true,
        supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
        defaultEffort: 'medium',
        contextWindow: 272000,
        maxContextWindow: 872000,
        supportsSearch: false,
        inputModalities: ['text', 'image'],
      },
      {
        id: 'gpt-5.6-terra',
        name: 'GPT-5.6-Terra',
        description: 'High-throughput deep coding model supporting ultra reasoning depth',
        provider: 'OpenAI',
        supportsEffort: true,
        supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
        defaultEffort: 'medium',
        contextWindow: 272000,
        maxContextWindow: 872000,
        supportsSearch: false,
        inputModalities: ['text', 'image'],
      },
      {
        id: 'gpt-reserve',
        name: 'GPT-Reserve',
        description: 'Fast reserve model for high-traffic and low-latency agent tasks',
        provider: 'OpenAI',
        supportsEffort: true,
        supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
        defaultEffort: 'medium',
        contextWindow: 272000,
        maxContextWindow: 872000,
        supportsSearch: false,
        inputModalities: ['text', 'image'],
      },
    ],
  },
};

export interface CliAdapterInfo {
  id: string;
  displayName: string;
  binaryName: string;
  available: boolean;
  version?: string;
  binaryPath?: string;
}

interface DaemonStoreState {
  availableAdapters: CliAdapterInfo[];
  selectedCli: string;
  cliCapabilities: CliCapabilities | null;
  availableModels: CliModelCapability[];
  isLoadingCapabilities: boolean;
  apiUrl: string;
  gatewayUrl: string;
  token: string | null;
  isAuthenticated: boolean;
  isInitializingAuth: boolean;
  currentUser: UserProfile | null;
  activeMachine: MachineInfo | null;
  machines: MachineInfo[];
  isLoadingMachines: boolean;
  connectionState: ConnectionState;
  isNetworkOnline: boolean;
  daemonStatus: DaemonStatusResult | null;
  pingRtt: string;
  sessions: RealSessionItem[];
  selectedWorkspace: string;
  workspaces: string[];
  knownWorkspaces: KnownWorkspaceItem[];
  targetWorkspacePath: string | null;
  activeSession: RealSessionItem | null;
  sessionMessages: RealMessageItem[];
  messagesOffset: number;
  hasMoreMessages: boolean;
  isLoadingOlderMessages: boolean;
  isLoadingMessages: boolean;
  isLoadingSessions: boolean;
  isSendingPrompt: boolean;
  isCancellingPrompt: boolean;
  pendingApproval: ApprovalRequest | null;
  decisionTrail: Array<{
    id: string;
    command: string;
    approved: boolean;
    timestamp: string;
    details: string;
  }>;
  sessionConfig: SessionConfig;
  terminalLines: TerminalOutputLine[];
  terminalHistory: string[];
  activeTerminalProcessId: string | null;
  isTerminalRunning: boolean;
  sessionArtifacts: CliArtifact[];
  isLoadingArtifacts: boolean;
  selectedArtifactContent: Record<string, string>;
  isLoadingArtifactContent: boolean;
  pushStatus: string;
  isPushRegistered: boolean;
  pushToken: string | null;
  notifyApprovals: boolean;
  notifyTurnComplete: boolean;
  notifyErrors: boolean;
  setNotificationPreference: (key: 'notifyApprovals' | 'notifyTurnComplete' | 'notifyErrors', enabled: boolean) => void;
  activeProposal: AutoHealerProposal | null;
  activePrReview: AutoPrReviewReport | null;
  isAutoHealerModalVisible: boolean;
  isSimulatingIncident: boolean;
  githubStatus: GithubAuthStatus | null;
  isCheckingGithub: boolean;
  isSavingGithubToken: boolean;
  theme: 'dark' | 'light' | 'swiss';
  cliWorkers: CliWorkerInfo[];
  isLoadingWorkers: boolean;
  isRestartingDaemon: boolean;
  daemonLogLines: string[];
  isLoadingDaemonLogs: boolean;

  // Actions
  init: () => Promise<void>;
  setTheme: (theme: 'dark' | 'light' | 'swiss') => void;
  toggleTheme: () => void;
  registerPushNotifications: () => Promise<void>;
  triggerTestPushNotification: () => Promise<{ success: boolean; message: string }>;
  openAutoHealerProposal: (proposal: AutoHealerProposal) => void;
  openAutoPrReview: (review: AutoPrReviewReport) => void;
  dismissAutoHealer: () => void;
  simulateAutoHealerIncident: (machineId?: string) => Promise<{ success: boolean; message: string; proposal?: AutoHealerProposal }>;
  simulatePrReview: (machineId?: string) => Promise<{ success: boolean; message: string; review?: AutoPrReviewReport }>;
  approveAutoHealerProposal: (incidentId: string, action: 'pr' | 'merge' | 'discard') => Promise<{ success: boolean; message: string }>;
  postPrReviewToGitHub: (prNumber: number, verdict: string, body?: string) => Promise<{ success: boolean; message: string }>;
  fetchGithubStatus: () => Promise<void>;
  saveGithubToken: (token: string) => Promise<{ success: boolean; username?: string; error?: string }>;
  configureGithub: (params: GithubConfigureParams) => Promise<{
    success: boolean;
    username?: string;
    gitUserName?: string;
    gitUserEmail?: string;
    error?: string;
  }>;
  testGithubConnection: () => Promise<GithubTestResult>;
  removeGithubToken: () => Promise<void>;
  connectGateway: () => Promise<void>;
  loginWithDev: () => Promise<boolean>;
  loginWithGoogle: (credential: string) => Promise<boolean>;
  loginWithToken: (token: string, user?: any) => Promise<boolean>;
  fetchUserProfile: () => Promise<UserProfile | null>;
  logout: () => void;
  execTerminalCommand: (command: string, cwd?: string) => Promise<{ exitCode: number }>;
  killTerminalCommand: () => Promise<boolean>;
  clearTerminal: () => void;
  refreshStatus: () => Promise<void>;
  fetchSessions: () => Promise<void>;
  fetchKnownWorkspaces: () => Promise<void>;
  fetchSessionArtifacts: (sessionId?: string) => Promise<CliArtifact[]>;
  fetchArtifactContent: (artifactPath: string) => Promise<string>;
  fetchFileBase64: (filePath: string) => Promise<string>;
  fetchFileUtf8: (filePath: string) => Promise<string>;
  workspaceTree: DaemonFileNode[] | null;
  isLoadingWorkspaceTree: boolean;
  fetchWorkspaceTree: (dirPath?: string) => Promise<DaemonFileNode[]>;
  fetchDirectorySuggestions: (parentPath?: string) => Promise<Array<{ name: string; fullPath: string }>>;
  browseDirectories: (path?: string) => Promise<DirectoryBrowseResult | null>;
  createDirectory: (parentPath: string, folderName: string) => Promise<{ ok: boolean; fullPath?: string; error?: string }>;
  startNewSessionInWorkspace: (workspacePath: string, config?: Partial<SessionConfig>) => void;
  fetchMachines: () => Promise<MachineInfo[]>;
  selectMachine: (machine: MachineInfo) => Promise<void>;
  unpairMachine: (machineId: string) => Promise<boolean>;
  generateMachinePairingToken: (machineName?: string) => Promise<{ token: string; installCommand: string; instructions: string } | null>;
  claimPairingSession: (codeOrPayload: string) => Promise<{ success: boolean; message: string; machine?: any }>;
  pairWithPayload: (payload: string) => Promise<{ success: boolean; message: string }>;
  renameSession: (sessionId: string, title: string) => Promise<boolean>;
  deleteSession: (sessionId: string) => Promise<boolean>;
  togglePinSession: (sessionId: string) => Promise<boolean>;
  selectSession: (session: RealSessionItem) => Promise<void>;
  createNewSession: () => void;
  loadOlderMessages: () => Promise<void>;
  reconcileActiveSession: () => Promise<void>;
  subscribeToSessionStream: (sessionId: string) => Promise<void>;
  sendPrompt: (
    promptText: string,
    attachments?: Array<{ name: string; path: string; uri?: string; mimeType?: string; size?: number }>
  ) => Promise<void>;
  uploadAttachment: (params: {
    name: string;
    base64: string;
    mimeType?: string;
    targetPath?: string;
    sessionId?: string;
  }) => Promise<{ name: string; path: string; size: number; mimeType?: string } | null>;
  cancelPrompt: () => Promise<boolean>;
  respondApproval: (allowed: boolean) => Promise<void>;
  dismissPendingApproval: () => void;
  setPendingApproval: (approval: ApprovalRequest | null) => void;
  pingHeartbeat: () => Promise<void>;
  setSelectedWorkspace: (ws: string) => void;
  setSelectedCli: (cliId: string) => Promise<void>;
  setSessionConfig: (config: Partial<SessionConfig>) => void;
  fetchCliCapabilities: (cliId?: string) => Promise<void>;
  fetchCliModels: (cliId?: string) => Promise<void>;
  setServerEndpoints: (urls: { apiUrl: string; gatewayUrl: string }) => Promise<void>;
  resetServerEndpoints: () => Promise<void>;
  testServerEndpoints: (apiUrl: string, gatewayUrl: string) => Promise<EndpointTestResult>;
  checkNetwork: () => Promise<boolean>;
  fetchCliWorkers: () => Promise<void>;
  killCliWorker: (sessionId: string) => Promise<boolean>;
  restartCliWorker: (sessionId: string) => Promise<boolean>;
  killAllIdleCliWorkers: () => Promise<number>;
  restartDaemonService: () => Promise<boolean>;
  stopDaemonService: () => Promise<boolean>;
  fetchDaemonLogs: (lines?: number) => Promise<void>;
  checkPreviewPort: (port: number) => Promise<{ port: number; listening: boolean; lanIps: string[]; localUrl: string; lanUrl?: string } | null>;
  detectPreviewProject: (cwd?: string) => Promise<{ hasPackageJson: boolean; isReact: boolean; isVite: boolean; isNext: boolean; devScript?: string; scripts: Record<string, string> } | null>;
  startPreviewServer: (params?: { cwd?: string; command?: string; script?: string }) => Promise<{ ok: boolean; pid?: number; command?: string } | null>;
  resolveDevServerTargetUrl: (port: number) => Promise<string>;
}

export const useDaemonStore = create<DaemonStoreState>((set, get) => ({
  apiUrl: resolveInitialApiUrl(),
  gatewayUrl: resolveInitialGatewayUrl(),
  token: null,
  isAuthenticated: false,
  isInitializingAuth: true,
  currentUser: null,
  activeMachine: null,
  machines: [],
  isLoadingMachines: false,
  connectionState: 'disconnected',
  isNetworkOnline: networkMonitor.getIsOnline(),
  availableAdapters: [
    {
      id: 'antigravity',
      displayName: 'Google Antigravity',
      binaryName: 'agy',
      available: true,
    },
    {
      id: 'codex',
      displayName: 'OpenAI Codex',
      binaryName: 'codex',
      available: true,
    },
  ],
  selectedCli: 'antigravity',
  cliCapabilities: DEFAULT_ANTIGRAVITY_CAPABILITIES,
  availableModels: DEFAULT_ANTIGRAVITY_CAPABILITIES.models.fallbackModels,
  isLoadingCapabilities: false,
  daemonStatus: null,
  pingRtt: '',
  sessions: [],
  selectedWorkspace: 'all',
  workspaces: [],
  knownWorkspaces: [],
  targetWorkspacePath: null,
  activeSession: null,
  sessionMessages: [],
  messagesOffset: 0,
  hasMoreMessages: false,
  isLoadingOlderMessages: false,
  isLoadingMessages: false,
  isLoadingSessions: false,
  isSendingPrompt: false,
  isCancellingPrompt: false,
  pendingApproval: null,
  decisionTrail: [],
  sessionConfig: {
    model: 'gemini-3.8-flash-high',
    effort: 'high',
    mode: 'auto',
    dangerouslySkipPermissions: true,
    search: false,
    worktree: false,
  },
  terminalLines: [],
  terminalHistory: [],
  activeTerminalProcessId: null,
  isTerminalRunning: false,
  sessionArtifacts: [],
  isLoadingArtifacts: false,
  selectedArtifactContent: {},
  isLoadingArtifactContent: false,
  pushStatus: 'Initializing...',
  isPushRegistered: false,
  pushToken: null,
  notifyApprovals: true,
  notifyTurnComplete: true,
  notifyErrors: true,
  setNotificationPreference: (key, enabled) => {
    set({ [key]: enabled });
    setNotificationPreferences({ [key]: enabled });
  },
  activeProposal: null,
  activePrReview: null,
  isAutoHealerModalVisible: false,
  isSimulatingIncident: false,
  githubStatus: null,
  isCheckingGithub: false,
  isSavingGithubToken: false,
  theme: 'swiss',
  cliWorkers: [],
  isLoadingWorkers: false,
  isRestartingDaemon: false,
  daemonLogLines: [],
  isLoadingDaemonLogs: false,
  workspaceTree: null,
  isLoadingWorkspaceTree: false,

  setTheme: (theme: 'dark' | 'light' | 'swiss') => {
    set({ theme });
    AsyncStorage.setItem('cloud_agent_theme', theme).catch(() => { });
  },

  toggleTheme: () => {
    const current = get().theme;
    const next = current === 'swiss' ? 'dark' : current === 'dark' ? 'light' : 'swiss';
    set({ theme: next });
    AsyncStorage.setItem('cloud_agent_theme', next).catch(() => { });
  },

  openAutoHealerProposal: (proposal: AutoHealerProposal) => {
    set({
      activeProposal: proposal,
      activePrReview: null,
      isAutoHealerModalVisible: true,
    });
  },

  openAutoPrReview: (review: AutoPrReviewReport) => {
    set({
      activePrReview: review,
      activeProposal: null,
      isAutoHealerModalVisible: true,
    });
  },

  dismissAutoHealer: () => {
    set({
      activeProposal: null,
      activePrReview: null,
      isAutoHealerModalVisible: false,
    });
  },

  simulateAutoHealerIncident: async (machineId?: string) => {
    const { gatewayUrl, activeMachine } = get();
    const targetId = machineId || activeMachine?.machineId;
    if (!targetId) {
      return { success: false, message: 'No target machine selected' };
    }
    set({ isSimulatingIncident: true });
    try {
      const cleanUrl = gatewayUrl.replace(/\/+$/, '');
      const res = await fetch(`${cleanUrl}/webhooks/simulate/${targetId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || `HTTP ${res.status}`);
      }
      if (data.proposal) {
        get().openAutoHealerProposal(data.proposal);
      }
      return {
        success: true,
        message: 'Auto-Healer incident simulated and verified!',
        proposal: data.proposal,
      };
    } catch (err: any) {
      return {
        success: false,
        message: err?.message || 'Simulation failed',
      };
    } finally {
      set({ isSimulatingIncident: false });
    }
  },

  simulatePrReview: async (machineId?: string) => {
    const { gatewayUrl, activeMachine } = get();
    const targetId = machineId || activeMachine?.machineId;
    if (!targetId) {
      return { success: false, message: 'No target machine selected' };
    }
    set({ isSimulatingIncident: true });
    try {
      const cleanUrl = gatewayUrl.replace(/\/+$/, '');
      const res = await fetch(`${cleanUrl}/webhooks/simulate-pr/${targetId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || `HTTP ${res.status}`);
      }
      if (data.review) {
        get().openAutoPrReview(data.review);
      }
      return {
        success: true,
        message: 'Autonomous PR review simulated and ready!',
        review: data.review,
      };
    } catch (err: any) {
      return {
        success: false,
        message: err?.message || 'PR simulation failed',
      };
    } finally {
      set({ isSimulatingIncident: false });
    }
  },

  approveAutoHealerProposal: async (incidentId: string, action: 'pr' | 'merge' | 'discard') => {
    const { activeProposal, targetWorkspacePath, activeSession } = get();
    const branchName = activeProposal?.branchName || `auto-healer/${incidentId}`;
    const workspacePath = activeSession?.workspacePath || targetWorkspacePath || undefined;

    try {
      const res: any = await mobileP2P.sendRpc('auto_healer.approve', {
        incidentId,
        branchName,
        action,
        workspacePath,
      });
      return {
        success: Boolean(res?.success ?? true),
        message: res?.message || `Proposal ${action} executed successfully.`,
      };
    } catch (err: any) {
      return {
        success: false,
        message: err?.message || 'Action failed',
      };
    }
  },

  postPrReviewToGitHub: async (prNumber: number, verdict: string, body?: string) => {
    const { targetWorkspacePath, activeSession } = get();
    const workspacePath = activeSession?.workspacePath || targetWorkspacePath || undefined;

    try {
      const res: any = await mobileP2P.sendRpc('auto_healer.post_pr_review', {
        prNumber,
        verdict,
        body,
        workspacePath,
      });
      return {
        success: Boolean(res?.success ?? true),
        message: res?.message || `PR Review posted to GitHub PR #${prNumber}.`,
      };
    } catch (err: any) {
      return {
        success: false,
        message: err?.message || 'Post review failed',
      };
    }
  },

  fetchGithubStatus: async () => {
    set({ isCheckingGithub: true });
    try {
      const res: any = await mobileP2P.sendRpc('github.status', {});
      set({ githubStatus: res });
    } catch (err: any) {
      set({ githubStatus: { authenticated: false, source: 'none', error: err?.message } });
    } finally {
      set({ isCheckingGithub: false });
    }
  },

  saveGithubToken: async (token: string) => {
    return get().configureGithub({ token, configureGitCredentials: true });
  },

  configureGithub: async (params: GithubConfigureParams) => {
    set({ isSavingGithubToken: true });
    try {
      const res: any = await mobileP2P.sendRpc('github.configure', { ...params });
      if (res?.success) {
        await get().fetchGithubStatus();
        return {
          success: true,
          username: res.username,
          gitUserName: res.gitUserName,
          gitUserEmail: res.gitUserEmail,
        };
      }
      return { success: false, error: res?.error || 'Failed to configure GitHub' };
    } catch (err: any) {
      return { success: false, error: err?.message || 'Configuration error' };
    } finally {
      set({ isSavingGithubToken: false });
    }
  },

  testGithubConnection: async () => {
    try {
      const res: any = await mobileP2P.sendRpc('github.testConnection', {});
      return res;
    } catch (err: any) {
      return {
        success: false,
        githubApiOk: false,
        gitInstalled: false,
        message: err?.message || 'Connection test failed',
        error: err?.message || 'Connection test failed',
      };
    }
  },

  removeGithubToken: async () => {
    try {
      await mobileP2P.sendRpc('github.removeToken', {});
      await get().fetchGithubStatus();
    } catch {
      // ignore
    }
  },

  registerPushNotifications: async () => {
    const { gatewayUrl, token, activeMachine } = get();
    try {
      const pushToken = await registerForPushNotificationsAsync({
        gatewayUrl,
        userToken: token || undefined,
        machineId: activeMachine?.machineId,
      });
      const pushState = getPushRegistrationState();
      set({
        pushStatus: pushState.statusMessage,
        isPushRegistered: pushState.isRegistered,
        pushToken: pushState.pushToken || pushToken,
      });
    } catch (e: any) {
      set({
        pushStatus: e?.message || 'Push registration failed',
        isPushRegistered: false,
      });
    }
  },

  triggerTestPushNotification: async () => {
    const { gatewayUrl, token } = get();
    try {
      // 1. If pushToken is missing, attempt to acquire and register it now
      if (!get().pushToken) {
        await get().registerPushNotifications();
      }

      // 2. Schedule a native OS system notification on device
      await scheduleNotification({
        title: 'Cloud Agent • Notification Alert',
        body: 'Native notification system is operational on your device!',
        type: 'info',
      });

      const pushState = getPushRegistrationState();

      if (pushState.pushToken) {
        // 3. Dispatch via Gateway to verify remote push delivery
        const ok = await triggerGatewayTestPush(gatewayUrl, token || undefined);
        return {
          success: ok,
          message: ok
            ? 'Native alert displayed & Gateway push sent! Check your notification shade.'
            : 'Native alert displayed. Gateway push failed.',
        };
      }

      return {
        success: false,
        message: pushState.statusMessage || 'Push token unavailable. Check FCM setup in EAS.',
      };
    } catch (e: any) {
      return {
        success: false,
        message: e?.message || 'Test push request failed',
      };
    }
  },

  setSessionConfig: (newCfg: Partial<SessionConfig>) => {
    set((state) => ({
      sessionConfig: { ...state.sessionConfig, ...newCfg },
      activeSession: state.activeSession
        ? {
          ...state.activeSession,
          ...(newCfg.model ? { model: newCfg.model } : {}),
        }
        : null,
      sessions: state.activeSession && newCfg.model
        ? state.sessions.map((s) =>
          s.id === state.activeSession!.id ? { ...s, model: newCfg.model! } : s
        )
        : state.sessions,
    }));
  },

  setSelectedWorkspace: (ws: string) => {
    set({ selectedWorkspace: ws });
  },

  setSelectedCli: async (cliId: string) => {
    if (!cliId || get().selectedCli === cliId) return;
    set({ selectedCli: cliId });
    try {
      await setStorageItem(STORAGE_KEY_SELECTED_CLI, cliId);
    } catch {
      // ignore
    }

    // 1. Fetch capabilities for new CLI
    await get().fetchCliCapabilities(cliId);

    // 2. Fetch models for new CLI
    await get().fetchCliModels(cliId);

    // 3. Set default model for the new CLI in sessionConfig
    const caps = get().cliCapabilities;
    const defaultModel =
      caps?.models?.fallbackModels?.find((m) => m.isDefault)?.id ||
      (cliId === 'codex' ? 'gpt-5.6-luna' : 'gemini-3.8-flash-high');
    const defaultEffort = caps?.defaultEffort || (cliId === 'codex' ? 'medium' : 'high');

    set((state) => ({
      sessionConfig: {
        ...state.sessionConfig,
        model: defaultModel,
        effort: defaultEffort as ReasoningEffort,
      },
      activeSession: null,
      sessionMessages: [],
    }));

    // 4. Reload sessions for the new CLI
    await get().fetchSessions();
  },

  init: async () => {
    const { apiUrl, gatewayUrl } = get();

    // Restore persisted theme (defaults to Swiss)
    try {
      const savedTheme = await AsyncStorage.getItem('cloud_agent_theme');
      if (savedTheme === 'light' || savedTheme === 'dark' || savedTheme === 'swiss') {
        set({ theme: savedTheme });
      } else {
        set({ theme: 'swiss' });
      }
    } catch {
      // ignore
    }

    // Restore persisted CLI provider
    try {
      const savedCli = await getStorageItem(STORAGE_KEY_SELECTED_CLI);
      if (savedCli) {
        const isCodex = savedCli === 'codex';
        const defaultModel = isCodex ? 'gpt-5.6-luna' : 'gemini-3.8-flash-high';
        const defaultEffort: ReasoningEffort = isCodex ? 'medium' : 'high';
        set((state) => ({
          selectedCli: savedCli,
          cliCapabilities: isCodex ? DEFAULT_CODEX_CAPABILITIES : DEFAULT_ANTIGRAVITY_CAPABILITIES,
          availableModels: isCodex
            ? DEFAULT_CODEX_CAPABILITIES.models.fallbackModels
            : DEFAULT_ANTIGRAVITY_CAPABILITIES.models.fallbackModels,
          sessionConfig: {
            ...state.sessionConfig,
            model:
              isCodex && (state.sessionConfig.model?.startsWith('gemini') || state.sessionConfig.model?.startsWith('claude'))
                ? defaultModel
                : !isCodex && state.sessionConfig.model?.startsWith('gpt')
                  ? defaultModel
                  : state.sessionConfig.model || defaultModel,
            effort: state.sessionConfig.effort || defaultEffort,
          },
        }));
      }
    } catch {
      // ignore
    }

    // Initialize notification channels and singletons only once across app lifecycle
    if (!hasInitializedGlobalListeners) {
      hasInitializedGlobalListeners = true;

      // Initialize notification channels and request permission immediately on app startup
      get().registerPushNotifications().catch(() => { });

      // Subscribe to network connectivity state
      networkMonitor.subscribe((isOnline) => {
        const prev = get().isNetworkOnline;
        set({ isNetworkOnline: isOnline });
        if (!prev && isOnline) {
          console.log('[DaemonStore] Network connectivity recovered. Reconnecting...');
          mobileP2P.reconnectNow();
          if (get().token) {
            get().refreshStatus();
            get().fetchSessions();
            get().reconcileActiveSession();
          }
        }
      });

      // Subscribe to connection state
      mobileP2P.onStateChange((state) => {
        set({ connectionState: state });
        if (state === 'disconnected' || state === 'error') {
          // Clear active subscription lock so reconnect can seamlessly re-attach
          activeSubscriptionSessionId = null;
        } else if (state === 'connected') {
          activeSubscriptionSessionId = null;
          get().refreshStatus();
          get().fetchSessions();
          get().fetchKnownWorkspaces();
          get().fetchMachines();
          get().fetchCliCapabilities();
          get().fetchCliModels();
          get().reconcileActiveSession();
          get().registerPushNotifications().catch(() => { });
        }
      });

      // Subscribe to live agent events
      mobileP2P.onEvent((event: any) => {
        if (!event) return;

        if (event.type === 'auto_healer.proposal' && event.proposal) {
          get().openAutoHealerProposal(event.proposal);
          return;
        }
        if (event.type === 'auto_healer.pr_review' && event.review) {
          get().openAutoPrReview(event.review);
          return;
        }
        if (event.type === 'github_agent.completed' && event.report) {
          const report = event.report;
          get().openAutoHealerProposal({
            incidentId: `gh_${report.issueNumber}`,
            title: `Issue #${report.issueNumber}: ${report.title}`,
            description: report.summary,
            source: 'github',
            branchName: report.branchName,
            diff: report.diff || '',
            testCommand: 'pnpm test',
            testOutput: report.testOutput || '',
            testsPassed: report.testPassed,
            createdAt: report.createdAt || new Date().toISOString(),
            status: report.prUrl ? 'approved' : 'pending_review',
            url: report.prUrl,
          });
          return;
        }

        if (event.type === 'tool_approval_required' || event.type === 'ask_user' || event.type === 'permission_request') {
          const data = event.data || event;
          const tool = event.tool || data.toolName || data.tool || 'bash';
          const cmd = event.command || data.command || event.prompt || data.prompt || (data.details ? JSON.stringify(data.details) : '');
          set({
            pendingApproval: {
              id: event.approvalId || data.id || `appr_${Date.now()}`,
              sessionId: event.sessionId || data.sessionId,
              tool,
              command: cmd,
              description: event.description || data.description || 'Elevated command requires approval',
              requestedAt: 'Just now',
              targetNode: get().activeMachine?.name || get().daemonStatus?.hostname || 'Local Machine',
              caller: 'Google Antigravity CLI',
              riskLevel: 'high',
            },
          });
          notifyApprovalRequired(tool, cmd).catch(() => { });
        } else {
          // Ensure session-scoped streaming events apply strictly to the active session
          const activeSessionId = get().activeSession?.id;
          const isMatchingSession =
            !event.sessionId ||
            !activeSessionId ||
            event.sessionId === activeSessionId ||
            (event.detectedSessionId && event.detectedSessionId === activeSessionId);
          if (
            !isMatchingSession &&
            (event.type === 'text_chunk' ||
              event.type === 'thought' ||
              event.type === 'tool_call' ||
              event.type === 'tool_result' ||
              event.type === 'status' ||
              event.type === 'error' ||
              event.type === 'artifact')
          ) {
            return;
          }

          if (event.type === 'text_chunk') {
            const text = typeof event.data === 'string'
              ? event.data
              : event.data?.text ?? event.text ?? '';
            const isDelta = typeof event.data === 'object' && event.data !== null && 'delta' in event.data
              ? (event.data as any).delta
              : true;
            if (!text) return;

            set((state) => {
              const msgs = [...state.sessionMessages];
              const lastMsg = msgs[msgs.length - 1];
              if (lastMsg && lastMsg.role === 'assistant') {
                const currentContent = typeof lastMsg.content === 'string' ? lastMsg.content : '';
                let newContent: string;
                if (!isDelta) {
                  newContent = text;
                } else if (text.length > 2 && currentContent.endsWith(text)) {
                  // Ignore redundant duplicate stream chunk
                  newContent = currentContent;
                } else {
                  newContent = currentContent + text;
                }
                msgs[msgs.length - 1] = {
                  ...lastMsg,
                  content: newContent,
                };
                return { sessionMessages: msgs };
              } else {
                return {
                  sessionMessages: [
                    ...msgs,
                    {
                      id: `asst_${Date.now()}`,
                      role: 'assistant',
                      content: text,
                      timestamp: new Date().toISOString(),
                    },
                  ],
                };
              }
            });
          } else if (event.type === 'thought') {
            const thought = event.data?.thought || event.thought || '';
            if (!thought) return;
            const isDelta =
              typeof event.data === 'object' && event.data !== null && 'delta' in event.data
                ? (event.data as any).delta
                : false;
            set((state) => {
              const msgs = [...state.sessionMessages];
              const lastMsg = msgs[msgs.length - 1];
              if (lastMsg && lastMsg.role === 'assistant') {
                const currentReasoning = typeof lastMsg.reasoning === 'string' ? lastMsg.reasoning : '';
                let newReasoning: string;
                if (!isDelta) {
                  newReasoning = thought;
                } else if (thought.length > 2 && currentReasoning.endsWith(thought)) {
                  // Ignore redundant duplicate thought chunk
                  newReasoning = currentReasoning;
                } else {
                  newReasoning = currentReasoning + thought;
                }
                msgs[msgs.length - 1] = {
                  ...lastMsg,
                  reasoning: newReasoning,
                };
                return { sessionMessages: msgs };
              } else {
                return {
                  sessionMessages: [
                    ...msgs,
                    {
                      id: `asst_${Date.now()}`,
                      role: 'assistant',
                      content: '',
                      reasoning: thought,
                      timestamp: new Date().toISOString(),
                    },
                  ],
                };
              }
            });
          } else if (event.type === 'tool_call') {
            const tcData = event.data || event;
            const toolCallId = tcData.id || `tc_${Date.now()}`;
            set((state) => {
              const msgs = [...state.sessionMessages];
              const lastMsg = msgs[msgs.length - 1];
              const newToolCall = {
                id: toolCallId,
                name: tcData.name || 'tool',
                arguments: tcData.arguments || {},
                status: 'running' as const,
              };
              if (lastMsg && lastMsg.role === 'assistant') {
                const existingCalls = lastMsg.toolCalls || [];
                const exists = existingCalls.some((c) => c.id === toolCallId);
                if (!exists) {
                  msgs[msgs.length - 1] = {
                    ...lastMsg,
                    toolCalls: [...existingCalls, newToolCall],
                  };
                }
                return { sessionMessages: msgs };
              } else {
                return {
                  sessionMessages: [
                    ...msgs,
                    {
                      id: `asst_${Date.now()}`,
                      role: 'assistant',
                      content: '',
                      toolCalls: [newToolCall],
                      timestamp: new Date().toISOString(),
                    },
                  ],
                };
              }
            });
          } else if (event.type === 'tool_result') {
            const trData = event.data || event;
            set((state) => {
              const msgs = [...state.sessionMessages];
              let updated = false;
              for (let i = msgs.length - 1; i >= 0; i--) {
                const msg = msgs[i];
                if (msg.toolCalls && msg.toolCalls.length > 0) {
                  const hasMatch = msg.toolCalls.some(
                    (tc) => tc.id === trData.toolCallId || tc.name === trData.name
                  );
                  if (hasMatch) {
                    const newToolCalls = msg.toolCalls.map((tc) => {
                      if (tc.id === trData.toolCallId || tc.name === trData.name) {
                        return {
                          ...tc,
                          result: trData.output ?? trData.result ?? '',
                          error: trData.error,
                          status: trData.isError || trData.error ? ('error' as const) : ('success' as const),
                          duration: trData.duration ? String(trData.duration) : tc.duration,
                        };
                      }
                      return tc;
                    });
                    msgs[i] = {
                      ...msg,
                      toolCalls: newToolCalls,
                    };
                    updated = true;
                    break;
                  }
                }
              }
              return updated ? { sessionMessages: msgs } : state;
            });
          } else if (event.type === 'error') {
            const errMsg = event.data?.error || event.error || (typeof event.data === 'string' ? event.data : 'Execution failed');
            notifyTurnError(errMsg).catch(() => { });
            set((state) => ({
              sessionMessages: [
                ...state.sessionMessages,
                {
                  id: `err_${Date.now()}`,
                  role: 'assistant',
                  content: `⚠️ Error: ${errMsg}`,
                  timestamp: new Date().toISOString(),
                },
              ],
              isSendingPrompt: false,
            }));
          } else if (event.type === 'status') {
            const statusVal = event.data?.status || event.status;
            const msg = event.data?.message || event.message;
            if (statusVal === 'error') {
              notifyTurnError(msg || 'Execution failed').catch(() => { });
              set((state) => ({
                sessionMessages: [
                  ...state.sessionMessages,
                  {
                    id: `err_${Date.now()}`,
                    role: 'assistant',
                    content: `⚠️ Error: ${msg || 'Execution failed'}`,
                    timestamp: new Date().toISOString(),
                  },
                ],
                isSendingPrompt: false,
              }));
            } else if (statusVal === 'done') {
              if (get().isSendingPrompt) {
                notifyTurnComplete(get().activeSession?.title || 'Active Session').catch(() => { });
              }
              set({ isSendingPrompt: false });
              get().fetchSessionArtifacts();
            }
          } else if (event.type === 'artifact') {
            get().fetchSessionArtifacts();
          } else if (event.type === 'terminal.output') {
            const trData = event.data || event;
            const text = trData.text || '';
            const stream = trData.stream || 'stdout';
            if (text) {
              set((state) => ({
                terminalLines: [
                  ...state.terminalLines,
                  {
                    id: `line_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
                    text,
                    stream,
                    timestamp: new Date().toISOString(),
                  },
                ],
              }));
            }
          }
        }
      });
    }

    try {
      requestNotificationPermission().catch(() => { });

      // Restore stored token, user profile, endpoints, and terminal history from persistent storage
      const [storedToken, storedUserJson, storedApi, storedGateway, storedTermHist] = await Promise.all([
        getStorageItem(STORAGE_KEY_TOKEN),
        getStorageItem(STORAGE_KEY_USER),
        getStorageItem(STORAGE_KEY_API),
        getStorageItem(STORAGE_KEY_GATEWAY),
        getStorageItem(STORAGE_KEY_TERMINAL_HISTORY),
      ]);

      if (storedTermHist) {
        try {
          const parsedHist = JSON.parse(storedTermHist);
          if (Array.isArray(parsedHist)) set({ terminalHistory: parsedHist });
        } catch {
          // ignore corrupted history
        }
      }

      let restoredUser: UserProfile | null = null;
      if (storedUserJson) {
        try {
          restoredUser = JSON.parse(storedUserJson);
        } catch {
          // ignore
        }
      }

      let effectiveApi = storedApi || get().apiUrl;
      if (isLocalhostOrLegacy(effectiveApi)) {
        effectiveApi = DEFAULT_DEPLOYED_GATEWAY_URL;
        setStorageItem(STORAGE_KEY_API, DEFAULT_DEPLOYED_GATEWAY_URL).catch(() => { });
      }

      let effectiveGateway = storedGateway || get().gatewayUrl;
      if (isLocalhostOrLegacy(effectiveGateway)) {
        effectiveGateway = DEFAULT_DEPLOYED_GATEWAY_URL;
        setStorageItem(STORAGE_KEY_GATEWAY, DEFAULT_DEPLOYED_GATEWAY_URL).catch(() => { });
      }

      if (storedToken) {
        set({
          token: storedToken,
          isAuthenticated: true,
          currentUser: restoredUser,
          apiUrl: effectiveApi,
          gatewayUrl: effectiveGateway,
        });
        get().fetchUserProfile().catch(() => { });
        await get().connectGateway();
        get().registerPushNotifications().catch(() => { });
      } else {
        set({
          apiUrl: effectiveApi,
          gatewayUrl: effectiveGateway,
        });
        get().registerPushNotifications().catch(() => { });
      }
    } catch (err) {
      console.error('[DaemonStore] Init error:', err);
    } finally {
      set({ isInitializingAuth: false });
    }
  },

  fetchMachines: async () => {
    const { gatewayUrl, token } = get();
    if (!token) return [];

    set({ isLoadingMachines: true });
    try {
      const machRes = await fetch(`${gatewayUrl}/api/machines`, {
        headers: { Authorization: `Bearer ${token}` },
      });

      if (!machRes.ok) {
        if (machRes.status === 401) {
          console.warn('[DaemonStore] Stored token rejected with 401 Unauthorized. Clearing stale auth session.');
          await removeStorageItem(STORAGE_KEY_TOKEN);
          await removeStorageItem(STORAGE_KEY_USER);
          set({
            token: null,
            isAuthenticated: false,
            currentUser: null,
            isLoadingMachines: false,
          });
          return [];
        }
        set({ isLoadingMachines: false });
        return get().machines;
      }

      const machData = await machRes.json();
      const machines: MachineInfo[] = (machData.machines || []).map((m: any) => ({
        machineId: m.machineId,
        name: m.name,
        platform: m.platform || 'Linux',
        arch: m.arch || 'x64',
        isOnline: m.isOnline ?? m.status === 'online',
        status: m.status,
      }));

      set({ machines, isLoadingMachines: false });

      // Keep activeMachine synced or auto-select first online/available machine
      const currentActive = get().activeMachine;
      const matched = machines.find((m) => m.machineId === currentActive?.machineId);
      if (!currentActive && machines.length > 0) {
        const next = machines.find((m) => m.isOnline) || machines[0];
        set({ activeMachine: next });
      } else if (matched) {
        set({ activeMachine: { ...currentActive, ...matched } });
      }

      return machines;
    } catch (err) {
      console.error('[DaemonStore] fetchMachines error:', err);
      set({ isLoadingMachines: false });
      return get().machines;
    }
  },

  selectMachine: async (machine: MachineInfo) => {
    const prev = get().activeMachine;
    if (prev?.machineId === machine.machineId) return;

    set({
      activeMachine: machine,
      sessions: [],
      activeSession: null,
      sessionMessages: [],
      sessionArtifacts: [],
      workspaces: [],
      knownWorkspaces: [],
      targetWorkspacePath: null,
      terminalLines: [],
    });

    await mobileP2P.switchMachine(machine.machineId);

    // Refresh telemetry, sessions, and workspaces for the new VPS
    await Promise.allSettled([
      get().refreshStatus(),
      get().fetchSessions(),
      get().fetchKnownWorkspaces(),
      get().fetchMachines(),
    ]);

    get().registerPushNotifications().catch(() => { });
  },

  unpairMachine: async (machineId: string) => {
    const { gatewayUrl, token } = get();
    if (!token) return false;

    try {
      const res = await fetch(`${gatewayUrl}/api/machines/${machineId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) return false;

      const remaining = get().machines.filter((m) => m.machineId !== machineId);
      set({ machines: remaining });

      if (get().activeMachine?.machineId === machineId) {
        if (remaining.length > 0) {
          const next = remaining.find((m) => m.isOnline) || remaining[0];
          await get().selectMachine(next);
        } else {
          set({
            activeMachine: null,
            sessions: [],
            activeSession: null,
            sessionMessages: [],
            sessionArtifacts: [],
          });
        }
      }
      return true;
    } catch (err) {
      console.error('[DaemonStore] unpairMachine error:', err);
      return false;
    }
  },

  connectGateway: async () => {
    const { gatewayUrl, token } = get();
    if (!token) return;

    try {
      const machines = await get().fetchMachines();
      const targetMachine = get().activeMachine || machines.find((m) => m.isOnline) || machines[0];
      if (targetMachine) {
        set({ activeMachine: targetMachine });
        await mobileP2P.connect(gatewayUrl, token, targetMachine.machineId);
        get().registerPushNotifications().catch(() => { });
      }
    } catch (err) {
      console.error('[DaemonStore] connectGateway error:', err);
    }
  },

  loginWithDev: async () => {
    const { gatewayUrl, apiUrl } = get();
    try {
      let loginRes: Response | null = null;
      try {
        loginRes = await fetch(`${gatewayUrl}/auth/dev-login`, { method: 'POST' });
      } catch { }
      if (!loginRes || !loginRes.ok) {
        loginRes = await fetch(`${apiUrl}/auth/dev-login`, { method: 'POST' });
      }
      if (!loginRes || !loginRes.ok) {
        throw new Error(`Dev login failed (status: ${loginRes?.status || 'unreachable'})`);
      }
      const login = await loginRes.json();
      const token = login.access_token;
      const devUser = login.user || {
        id: 'dev_user_1',
        name: 'Developer',
        email: 'developer@cloud-agent.internal',
      };
      await setStorageItem(STORAGE_KEY_TOKEN, token);
      await setStorageItem(STORAGE_KEY_USER, JSON.stringify(devUser));
      set({
        token,
        isAuthenticated: true,
        currentUser: devUser,
      });
      await get().connectGateway();
      return true;
    } catch (err) {
      console.error('[DaemonStore] loginWithDev error:', err);
      return false;
    }
  },

  loginWithToken: async (token: string, user?: any) => {
    try {
      await setStorageItem(STORAGE_KEY_TOKEN, token);
      if (user) {
        await setStorageItem(STORAGE_KEY_USER, JSON.stringify(user));
      }
      set({
        token,
        isAuthenticated: true,
        currentUser: user || null,
      });
      get().fetchUserProfile().catch(() => { });
      await get().connectGateway();
      get().registerPushNotifications().catch(() => { });
      return true;
    } catch (err) {
      console.error('[DaemonStore] loginWithToken error:', err);
      return false;
    }
  },

  fetchUserProfile: async () => {
    const { gatewayUrl, token, currentUser } = get();
    if (!token) return null;
    try {
      const res = await fetch(`${gatewayUrl}/auth/me`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) return null;
      const data = await res.json();
      if (data && (data.email || data.name)) {
        const updatedUser: UserProfile = {
          id: data.id || currentUser?.id || 'user',
          name: data.name || currentUser?.name || 'User',
          email: data.email || currentUser?.email || '',
          avatarUrl: data.avatarUrl || data.avatar_url || currentUser?.avatarUrl,
        };
        set({ currentUser: updatedUser });
        await setStorageItem(STORAGE_KEY_USER, JSON.stringify(updatedUser));
        return updatedUser;
      }
    } catch (err) {
      // Non-blocking background fetch
    }
    return null;
  },

  loginWithGoogle: async (credential: string) => {
    const { apiUrl } = get();
    try {
      const res = await fetch(`${apiUrl}/auth/google`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ credential }),
      });
      if (!res.ok) return false;
      const data = await res.json();
      const token = data.access_token;
      await setStorageItem(STORAGE_KEY_TOKEN, token);
      if (data.user) {
        await setStorageItem(STORAGE_KEY_USER, JSON.stringify(data.user));
      }
      set({
        token,
        isAuthenticated: true,
        currentUser: data.user || null,
      });
      await get().connectGateway();
      get().registerPushNotifications().catch(() => { });
      return true;
    } catch (err) {
      console.error('[DaemonStore] loginWithGoogle error:', err);
      return false;
    }
  },

  logout: () => {
    mobileP2P.disconnect();
    removeStorageItem(STORAGE_KEY_TOKEN);
    removeStorageItem(STORAGE_KEY_USER);
    set({
      token: null,
      isAuthenticated: false,
      currentUser: null,
      activeMachine: null,
      machines: [],
      sessions: [],
      activeSession: null,
      sessionMessages: [],
      sessionArtifacts: [],
      connectionState: 'disconnected',
    });
  },

  execTerminalCommand: async (command: string, cwd?: string) => {
    const cleanCmd = command.trim();
    if (!cleanCmd) return { exitCode: 0 };

    const activeWs = cwd || get().targetWorkspacePath || get().activeSession?.workspacePath;
    const execId = `term_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;

    // Update command history: deduplicate, prepend to top, cap at 50
    const currentHist = get().terminalHistory;
    const nextHist = [cleanCmd, ...currentHist.filter((c) => c !== cleanCmd)].slice(0, 50);
    setStorageItem(STORAGE_KEY_TERMINAL_HISTORY, JSON.stringify(nextHist)).catch(() => { });

    set((state) => ({
      isTerminalRunning: true,
      activeTerminalProcessId: execId,
      terminalHistory: nextHist,
      terminalLines: [
        ...state.terminalLines,
        {
          id: `cmd_${Date.now()}`,
          text: `$ ${cleanCmd}`,
          stream: 'info',
          timestamp: new Date().toISOString(),
        },
      ],
    }));

    try {
      const res = await mobileP2P.sendRpc<{ exitCode: number; durationMs?: number }>(
        'terminal.exec',
        { command: cleanCmd, cwd: activeWs },
        180000,
        execId
      );
      set((state) => ({
        isTerminalRunning: false,
        activeTerminalProcessId: null,
        terminalLines: [
          ...state.terminalLines,
          {
            id: `done_${Date.now()}`,
            text: `[Process exited with code ${res?.exitCode ?? 0}]`,
            stream: (res?.exitCode ?? 0) === 0 ? 'info' : 'stderr',
            timestamp: new Date().toISOString(),
          },
        ],
      }));
      return res || { exitCode: 0 };
    } catch (err: any) {
      set((state) => ({
        isTerminalRunning: false,
        activeTerminalProcessId: null,
        terminalLines: [
          ...state.terminalLines,
          {
            id: `err_${Date.now()}`,
            text: `Error: ${err?.message || 'Execution failed'}`,
            stream: 'stderr',
            timestamp: new Date().toISOString(),
          },
        ],
      }));
      return { exitCode: 1 };
    }
  },

  killTerminalCommand: async () => {
    const { activeTerminalProcessId, isTerminalRunning } = get();
    if (!isTerminalRunning) return false;

    try {
      const targetId = activeTerminalProcessId || undefined;
      await mobileP2P.sendRpc('terminal.kill', { targetId });
      set((state) => ({
        isTerminalRunning: false,
        activeTerminalProcessId: null,
        terminalLines: [
          ...state.terminalLines,
          {
            id: `kill_${Date.now()}`,
            text: `[Process terminated by operator (SIGTERM)]`,
            stream: 'stderr',
            timestamp: new Date().toISOString(),
          },
        ],
      }));
      return true;
    } catch (err) {
      console.warn('[DaemonStore] killTerminalCommand failed:', err);
      return false;
    }
  },

  clearTerminal: () => {
    set({ terminalLines: [] });
  },

  fetchKnownWorkspaces: async () => {
    try {
      const res = await mobileP2P.sendRpc<{ workspaces: KnownWorkspaceItem[] }>('workspaces.list');
      if (res && Array.isArray(res.workspaces)) {
        set({ knownWorkspaces: res.workspaces });
        if (!get().targetWorkspacePath && res.workspaces.length > 0) {
          set({ targetWorkspacePath: res.workspaces[0].path });
        }
      }
    } catch (err) {
      console.error('[DaemonStore] fetchKnownWorkspaces error:', err);
    }
  },

  fetchSessionArtifacts: async (sessionId?: string) => {
    const targetId = sessionId || get().activeSession?.id;
    if (!targetId) {
      set({ sessionArtifacts: [] });
      return [];
    }
    set({ isLoadingArtifacts: true });
    try {
      const resp = await mobileP2P.sendRpc<any>('sessions.get', {
        cli: get().selectedCli,
        sessionId: targetId,
        includeArtifacts: true,
      });
      const artifacts: CliArtifact[] = Array.isArray(resp?.artifacts) ? resp.artifacts : [];
      set({ sessionArtifacts: artifacts, isLoadingArtifacts: false });
      return artifacts;
    } catch (err) {
      console.error('[DaemonStore] fetchSessionArtifacts error:', err);
      set({ isLoadingArtifacts: false });
      return [];
    }
  },

  fetchArtifactContent: async (artifactPath: string) => {
    const cached = get().selectedArtifactContent[artifactPath];
    if (cached !== undefined) return cached;

    set({ isLoadingArtifactContent: true });
    try {
      const res = await mobileP2P.sendRpc<any>('fs.read', { path: artifactPath });
      const content = typeof res?.content === 'string' ? res.content : '';
      set((state) => ({
        selectedArtifactContent: {
          ...state.selectedArtifactContent,
          [artifactPath]: content,
        },
        isLoadingArtifactContent: false,
      }));
      return content;
    } catch (err) {
      console.error('[DaemonStore] fetchArtifactContent error:', err);
      set({ isLoadingArtifactContent: false });
      return '';
    }
  },

  fetchFileBase64: async (filePath: string) => {
    if (!filePath) return '';
    const cached = get().selectedArtifactContent[`base64_${filePath}`];
    if (cached !== undefined) return cached;
    try {
      const res = await mobileP2P.sendRpc<any>('fs.read', { path: filePath, encoding: 'base64' });
      const content = typeof res?.content === 'string' ? res.content : '';
      set((state) => ({
        selectedArtifactContent: {
          ...state.selectedArtifactContent,
          [`base64_${filePath}`]: content,
        },
      }));
      return content;
    } catch (err) {
      console.error('[DaemonStore] fetchFileBase64 error:', err);
      return '';
    }
  },

  fetchFileUtf8: async (filePath: string) => {
    if (!filePath) return '';
    const cached = get().selectedArtifactContent[`utf8_${filePath}`];
    if (cached !== undefined) return cached;
    try {
      const res = await mobileP2P.sendRpc<any>('fs.read', { path: filePath, encoding: 'utf8' });
      const content = typeof res?.content === 'string' ? res.content : '';
      set((state) => ({
        selectedArtifactContent: {
          ...state.selectedArtifactContent,
          [`utf8_${filePath}`]: content,
        },
      }));
      return content;
    } catch (err) {
      console.error('[DaemonStore] fetchFileUtf8 error:', err);
      return '';
    }
  },

  fetchWorkspaceTree: async (dirPath?: string) => {
    const targetPath = dirPath || get().activeSession?.workspacePath || get().targetWorkspacePath || undefined;
    set({ isLoadingWorkspaceTree: true });
    try {
      const res = await mobileP2P.sendRpc<any>('fs.tree', { path: targetPath, maxDepth: 4 });
      const tree: DaemonFileNode[] = Array.isArray(res) ? res : Array.isArray(res?.result) ? res.result : [];
      set({ workspaceTree: tree, isLoadingWorkspaceTree: false });
      return tree;
    } catch (err) {
      console.error('[DaemonStore] fetchWorkspaceTree error:', err);
      set({ isLoadingWorkspaceTree: false });
      return [];
    }
  },

  fetchDirectorySuggestions: async (parentPath?: string) => {
    try {
      const res = await mobileP2P.sendRpc<any>(
        'fs.listDirs',
        { parentPath }
      );
      return res?.dirs || [];
    } catch (err) {
      console.error('[DaemonStore] fetchDirectorySuggestions error:', err);
      return [];
    }
  },

  browseDirectories: async (targetPath?: string) => {
    try {
      const res = await mobileP2P.sendRpc<DirectoryBrowseResult>('fs.listDirs', {
        path: targetPath,
        parentPath: targetPath,
      });
      return res || null;
    } catch (err) {
      console.error('[DaemonStore] browseDirectories error:', err);
      return null;
    }
  },

  createDirectory: async (parentPath: string, folderName: string) => {
    try {
      const res = await mobileP2P.sendRpc<{ ok: boolean; fullPath: string; name: string }>('fs.createDir', {
        parentPath,
        name: folderName,
      });
      return { ok: true, fullPath: res.fullPath };
    } catch (err: any) {
      console.error('[DaemonStore] createDirectory error:', err);
      return { ok: false, error: err?.message || 'Failed to create directory on host' };
    }
  },

  startNewSessionInWorkspace: (workspacePath: string, config?: Partial<SessionConfig>) => {
    const cleanPath = (workspacePath || '').replace(/\\/g, '/');
    const parts = cleanPath.split('/').filter(Boolean);
    const workspaceName = parts.length > 0 ? parts[parts.length - 1] : 'default';

    set((state) => {
      const updatedWorkspaces = state.workspaces.includes(workspaceName)
        ? state.workspaces
        : [...state.workspaces, workspaceName];
      return {
        activeSession: null,
        targetWorkspacePath: workspacePath,
        workspaces: updatedWorkspaces,
        sessionMessages: [],
        sessionArtifacts: [],
        messagesOffset: 0,
        hasMoreMessages: false,
        isLoadingOlderMessages: false,
        sessionConfig: config ? { ...state.sessionConfig, ...config } : state.sessionConfig,
      };
    });
  },

  generateMachinePairingToken: async (machineName?: string) => {
    const { gatewayUrl, token } = get();
    if (!token) return null;
    try {
      const res = await fetch(`${gatewayUrl}/api/machines/token`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ name: machineName }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      return {
        token: data.token,
        installCommand: data.installCommand,
        instructions: data.instructions,
      };
    } catch (err) {
      console.error('[DaemonStore] generateMachinePairingToken error:', err);
      return null;
    }
  },

  claimPairingSession: async (codeOrPayload: string) => {
    const { gatewayUrl, token } = get();
    if (!token) {
      return { success: false, message: 'Must be logged in to pair a machine.' };
    }

    try {
      const trimmed = codeOrPayload.trim();
      let pairId = '';
      let secret = '';
      let code = '';
      let machineName = '';

      if (trimmed.startsWith('ca_pair://claim?')) {
        const queryStr = trimmed.slice('ca_pair://claim?'.length);
        const params = new URLSearchParams(queryStr);
        pairId = params.get('id') || '';
        secret = params.get('secret') || '';
        code = params.get('code') || '';
        machineName = params.get('name') || '';
      } else if (trimmed.startsWith('ca_pair://connect?')) {
        return get().pairWithPayload(trimmed);
      } else {
        code = trimmed.toUpperCase();
        if (!code.startsWith('CA-') && /^\d{4}$/.test(code)) {
          code = `CA-${code}`;
        }
      }

      const res = await fetch(`${gatewayUrl}/api/machines/pair/claim`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          pairId: pairId || undefined,
          secret: secret || undefined,
          code: code || undefined,
          name: machineName || undefined,
        }),
      });

      if (!res.ok) {
        const errJson = await res.json().catch(() => ({}));
        throw new Error(errJson.error || `Claim failed (status ${res.status})`);
      }

      const data = await res.json();
      await get().fetchMachines();

      if (data.machine && (!get().activeMachine || !get().activeMachine?.isOnline)) {
        const freshMachine: MachineInfo = {
          machineId: data.machine.machineId,
          name: data.machine.name,
          platform: 'linux',
          arch: 'x64',
          isOnline: true,
          status: 'online',
        };
        set({ activeMachine: freshMachine });
        await get().connectGateway();
      }

      return {
        success: true,
        message: data.message || `Machine "${data.machine?.name || 'Node'}" paired successfully!`,
        machine: data.machine,
      };
    } catch (err: any) {
      console.error('[DaemonStore] claimPairingSession error:', err);
      return { success: false, message: err?.message || 'Failed to claim machine.' };
    }
  },

  pairWithPayload: async (payload: string) => {
    try {
      let token = '';
      let machineId = '';
      let machineName = '';
      let gateway = get().gatewayUrl;

      const trimmed = payload.trim();
      if (trimmed.startsWith('ca_pair://claim?') || /^CA-\d{4}$/i.test(trimmed)) {
        return get().claimPairingSession(trimmed);
      }

      if (trimmed.startsWith('ca_pair://connect?')) {
        const queryStr = trimmed.slice('ca_pair://connect?'.length);
        const params = new URLSearchParams(queryStr);
        token = params.get('token') || '';
        machineId = params.get('machineId') || '';
        machineName = params.get('name') || '';
        if (params.get('gateway')) {
          gateway = params.get('gateway')!;
        }
      } else if (trimmed.startsWith('ca_mach_') || trimmed.length > 20) {
        token = trimmed;
      } else {
        return { success: false, message: 'Invalid pairing format. Expected ca_pair:// URL or token.' };
      }

      if (!token) {
        return { success: false, message: 'No valid token found in payload.' };
      }

      set({
        token,
        isAuthenticated: true,
        gatewayUrl: gateway,
        ...(machineId
          ? {
            activeMachine: {
              machineId,
              name: machineName || 'Paired Machine',
              platform: 'linux',
              arch: 'x64',
              isOnline: true,
              status: 'online',
            },
          }
          : {}),
      });

      await get().connectGateway();
      return { success: true, message: 'Machine paired successfully!' };
    } catch (err: any) {
      console.error('[DaemonStore] pairWithPayload error:', err);
      return { success: false, message: err?.message || 'Failed to pair machine.' };
    }
  },

  refreshStatus: async () => {
    try {
      const currentCli = get().selectedCli;
      const result = await mobileP2P.sendRpc<DaemonStatusResult>('daemon.status', { cli: currentCli });
      if (result) {
        set({ daemonStatus: result });
        if (Array.isArray(result.adapters)) {
          const avail = result.availability || {};
          const mappedAdapters: CliAdapterInfo[] = result.adapters.map((a: any) => ({
            id: a.id,
            displayName: a.displayName || a.name || a.id,
            binaryName: a.binaryName || a.id,
            available: avail[a.id]?.available ?? false,
            version: avail[a.id]?.version,
            binaryPath: avail[a.id]?.binaryPath,
          }));
          set({ availableAdapters: mappedAdapters });
        }
        if (result.capabilities) {
          set({
            cliCapabilities: result.capabilities,
            availableModels:
              result.capabilities.models?.fallbackModels && result.capabilities.models.fallbackModels.length > 0
                ? result.capabilities.models.fallbackModels
                : get().availableModels,
          });
        }
      }
      get().fetchCliWorkers().catch(() => { });
    } catch (err) {
      console.error('[DaemonStore] refreshStatus error:', err);
    }
  },

  fetchCliWorkers: async () => {
    set({ isLoadingWorkers: true });
    try {
      const res = await mobileP2P.sendRpc<{ workers: CliWorkerInfo[] }>('daemon.workers', {}, 15000);
      if (res && Array.isArray(res.workers)) {
        set({ cliWorkers: res.workers });
      }
    } catch (err) {
      console.warn('[useDaemonStore] fetchCliWorkers error:', err);
    } finally {
      set({ isLoadingWorkers: false });
    }
  },

  killCliWorker: async (sessionId: string) => {
    try {
      const res = await mobileP2P.sendRpc<{ ok: boolean; killed: boolean }>(
        'daemon.kill_worker',
        { sessionId },
        15000
      );
      if (res?.ok) {
        set((s) => ({
          cliWorkers: s.cliWorkers.filter((w) => w.sessionId !== sessionId),
        }));
        return true;
      }
      return false;
    } catch (err) {
      console.warn('[useDaemonStore] killCliWorker error:', err);
      return false;
    }
  },

  restartCliWorker: async (sessionId: string) => {
    try {
      const res = await mobileP2P.sendRpc<{ ok: boolean; restarted: boolean }>(
        'daemon.restart_worker',
        { sessionId },
        20000
      );
      if (res?.ok) {
        await get().fetchCliWorkers();
        return true;
      }
      return false;
    } catch (err) {
      console.warn('[useDaemonStore] restartCliWorker error:', err);
      return false;
    }
  },

  killAllIdleCliWorkers: async () => {
    try {
      const res = await mobileP2P.sendRpc<{ count: number }>(
        'daemon.kill_all_workers',
        {},
        15000
      );
      const count = res?.count ?? 0;
      await get().fetchCliWorkers();
      return count;
    } catch (err) {
      console.warn('[useDaemonStore] killAllIdleCliWorkers error:', err);
      return 0;
    }
  },

  restartDaemonService: async () => {
    set({ isRestartingDaemon: true });
    try {
      const res = await mobileP2P.sendRpc<{ ok: boolean }>('daemon.restart', {}, 15000);
      return Boolean(res?.ok);
    } catch (err) {
      console.warn('[useDaemonStore] restartDaemonService error:', err);
      return false;
    } finally {
      setTimeout(() => {
        set({ isRestartingDaemon: false });
      }, 4000);
    }
  },

  stopDaemonService: async () => {
    try {
      const res = await mobileP2P.sendRpc<{ ok: boolean }>('daemon.stop', {}, 15000);
      return Boolean(res?.ok);
    } catch (err) {
      console.warn('[useDaemonStore] stopDaemonService error:', err);
      return false;
    }
  },

  fetchDaemonLogs: async (lines = 100) => {
    set({ isLoadingDaemonLogs: true });
    try {
      const res = await mobileP2P.sendRpc<{ lines: string[]; path: string }>(
        'daemon.logs',
        { lines },
        15000
      );
      if (res && Array.isArray(res.lines)) {
        set({ daemonLogLines: res.lines });
      }
    } catch (err) {
      console.warn('[useDaemonStore] fetchDaemonLogs error:', err);
    } finally {
      set({ isLoadingDaemonLogs: false });
    }
  },

  checkPreviewPort: async (port: number) => {
    try {
      const res = await mobileP2P.sendRpc<any>('preview.check_port', { port }, 5000);
      return res || null;
    } catch {
      return null;
    }
  },

  detectPreviewProject: async (cwd?: string) => {
    try {
      const activeSession = get().activeSession;
      const targetCwd = cwd || activeSession?.workspacePath || get().targetWorkspacePath || undefined;
      const res = await mobileP2P.sendRpc<any>('preview.detect_project', { cwd: targetCwd }, 5000);
      return res || null;
    } catch {
      return null;
    }
  },

  startPreviewServer: async (params?: { cwd?: string; command?: string; script?: string }) => {
    try {
      const activeSession = get().activeSession;
      const targetCwd = params?.cwd || activeSession?.workspacePath || get().targetWorkspacePath || undefined;
      const res = await mobileP2P.sendRpc<any>('preview.start_server', {
        cwd: targetCwd,
        command: params?.command,
        script: params?.script,
      }, 10000);
      return res || null;
    } catch {
      return null;
    }
  },

  resolveDevServerTargetUrl: async (port: number): Promise<string> => {
    const { gatewayUrl, activeMachine } = get();
    const machineId = mobileP2P.getMachineId() || activeMachine?.machineId;
    const defaultHost = getDefaultHost();

    // 1. If connected via Gateway, register an ephemeral tunnel proxy for this port
    if (gatewayUrl && machineId) {
      try {
        const httpGw = gatewayUrl.replace(/^ws(s)?:\/\//, 'http$1://').replace(/\/+$/, '');
        const resp = await fetch(`${httpGw}/api/tunnel/register`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ port, machineId, name: `Port ${port}` }),
        });
        if (resp.ok) {
          const data = await resp.json();
          if (data?.previewUrl) {
            const gwHost = httpGw.replace(/^https?:\/\//, '');
            const finalUrl = data.previewUrl.replace(/localhost(:\d+)?/i, gwHost);
            return finalUrl;
          }
        }
      } catch (err) {
        console.warn('[DaemonStore] Gateway tunnel register failed, falling back to direct host LAN:', err);
      }
    }

    // 2. Direct LAN IP fallback
    if (Platform.OS === 'web') {
      return `http://localhost:${port}`;
    }
    return `http://${defaultHost}:${port}`;
  },

  fetchCliCapabilities: async (cliId?: string) => {
    const targetCli = cliId || get().selectedCli;
    try {
      set({ isLoadingCapabilities: true });
      const caps = await mobileP2P.sendRpc<CliCapabilities>('cli.capabilities', { cli: targetCli });
      if (caps) {
        set({
          cliCapabilities: caps,
          availableModels:
            caps.models?.fallbackModels && caps.models.fallbackModels.length > 0
              ? caps.models.fallbackModels
              : get().availableModels,
        });
      }
    } catch (err) {
      console.warn('[DaemonStore] fetchCliCapabilities error:', err);
      if (!get().cliCapabilities || get().cliCapabilities?.cliId !== targetCli) {
        set({
          cliCapabilities:
            targetCli === 'codex' ? DEFAULT_CODEX_CAPABILITIES : DEFAULT_ANTIGRAVITY_CAPABILITIES,
          availableModels:
            targetCli === 'codex'
              ? DEFAULT_CODEX_CAPABILITIES.models.fallbackModels
              : DEFAULT_ANTIGRAVITY_CAPABILITIES.models.fallbackModels,
        });
      }
    } finally {
      set({ isLoadingCapabilities: false });
    }
  },

  fetchCliModels: async (cliId?: string) => {
    try {
      const targetCli = cliId || get().selectedCli;
      const res = await mobileP2P.sendRpc<{ models: CliModelCapability[] }>('cli.models', { cli: targetCli });
      if (res?.models && Array.isArray(res.models) && res.models.length > 0) {
        set({ availableModels: res.models });
      }
    } catch (err) {
      console.warn('[DaemonStore] fetchCliModels error:', err);
    }
  },

  fetchSessions: async () => {
    set({ isLoadingSessions: true });
    try {
      const currentCli = get().selectedCli;
      const resp = await mobileP2P.sendRpc<{ items: any[]; total: number }>('sessions.list', {
        cli: currentCli,
        limit: 50,
      });

      if (resp && Array.isArray(resp.items)) {
        const parsed: RealSessionItem[] = resp.items.map((item: any) => {
          const cleanPath = (item.workspacePath || '').replace(/\\/g, '/');
          const parts = cleanPath.split('/').filter(Boolean);
          const workspaceName = parts.length > 0 ? parts[parts.length - 1] : 'default';

          return {
            id: item.id,
            title: item.title || `Session ${item.id.slice(0, 8)}`,
            workspacePath: item.workspacePath || '',
            workspaceName,
            createdAt: item.createdAt || new Date().toISOString(),
            updatedAt: item.updatedAt || new Date().toISOString(),
            messageCount: item.messageCount || 0,
            model: item.model || 'antigravity-runtime',
            status: item.status || 'idle',
            pinned: Boolean(item.pinned),
          };
        });

        const targetWsName = get().targetWorkspacePath
          ? (get().targetWorkspacePath || '').replace(/\\/g, '/').split('/').filter(Boolean).pop() || ''
          : '';
        const uniqueWorkspaces = Array.from(
          new Set([
            ...parsed.map((s) => s.workspaceName),
            ...get().knownWorkspaces.map((k) => k.name),
            ...(targetWsName ? [targetWsName] : []),
          ].filter(Boolean))
        );

        const activeSess = get().activeSession;
        const mergedSessions = activeSess && !parsed.some((s) => s.id === activeSess.id)
          ? [activeSess, ...parsed]
          : parsed;

        set({
          sessions: mergedSessions,
          workspaces: uniqueWorkspaces,
          isLoadingSessions: false,
        });

        // Auto-select first session ONLY IF none selected AND we don't have active chat messages
        if (!get().activeSession && mergedSessions.length > 0) {
          if (get().sessionMessages.length === 0) {
            get().selectSession(mergedSessions[0]);
          } else {
            // Associate with newly created session on disk without wiping in-memory sessionMessages
            set({ activeSession: mergedSessions[0] });
          }
        }
      } else {
        set({ isLoadingSessions: false });
      }
    } catch (err) {
      console.error('[DaemonStore] fetchSessions error:', err);
      set({ isLoadingSessions: false });
    }
  },

  renameSession: async (sessionId: string, title: string) => {
    try {
      await mobileP2P.sendRpc('sessions.rename', { cli: get().selectedCli, sessionId, title });
      set((state) => ({
        sessions: state.sessions.map((s) => (s.id === sessionId ? { ...s, title } : s)),
        activeSession:
          state.activeSession?.id === sessionId
            ? { ...state.activeSession, title }
            : state.activeSession,
      }));
      return true;
    } catch (err) {
      console.error('[DaemonStore] renameSession error:', err);
      return false;
    }
  },

  togglePinSession: async (sessionId: string) => {
    const current = get().sessions.find((s) => s.id === sessionId);
    const newPinned = !current?.pinned;
    try {
      await mobileP2P.sendRpc('sessions.pin', { cli: get().selectedCli, sessionId, pinned: newPinned });
      set((state) => {
        const updated = state.sessions.map((s) =>
          s.id === sessionId ? { ...s, pinned: newPinned } : s
        );
        updated.sort((a, b) => {
          if (Boolean(a.pinned) !== Boolean(b.pinned)) {
            return a.pinned ? -1 : 1;
          }
          return new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime();
        });
        return {
          sessions: updated,
          activeSession:
            state.activeSession?.id === sessionId
              ? { ...state.activeSession, pinned: newPinned }
              : state.activeSession,
        };
      });
      return true;
    } catch (err) {
      console.error('[DaemonStore] togglePinSession error:', err);
      return false;
    }
  },

  deleteSession: async (sessionId: string) => {
    try {
      await mobileP2P.sendRpc('sessions.delete', { cli: get().selectedCli, sessionId });
      set((state) => ({
        sessions: state.sessions.filter((s) => s.id !== sessionId),
        activeSession: state.activeSession?.id === sessionId ? null : state.activeSession,
        sessionMessages: state.activeSession?.id === sessionId ? [] : state.sessionMessages,
      }));
      return true;
    } catch (err) {
      console.error('[DaemonStore] deleteSession error:', err);
      return false;
    }
  },

  selectSession: async (session: RealSessionItem) => {
    // If selecting the currently active session and it already has messages, avoid wiping
    if (get().activeSession?.id === session.id && get().sessionMessages.length > 0) {
      if (session.workspacePath && get().targetWorkspacePath !== session.workspacePath) {
        set({ targetWorkspacePath: session.workspacePath });
      }
      if (session.model && get().sessionConfig.model !== session.model) {
        set((state) => ({
          sessionConfig: { ...state.sessionConfig, model: session.model! },
        }));
      }
      get().fetchSessionArtifacts(session.id);
      return;
    }
    set({
      activeSession: session,
      targetWorkspacePath: session.workspacePath || null,
      sessionConfig: {
        ...get().sessionConfig,
        ...(session.model ? { model: session.model } : {}),
      },
      sessionMessages: [],
      sessionArtifacts: [],
      messagesOffset: 0,
      hasMoreMessages: false,
      isLoadingOlderMessages: false,
      isLoadingMessages: true,
    });
    get().fetchSessionArtifacts(session.id);
    try {
      // Query the latest 50 messages in reverse chronological order
      const resp = await mobileP2P.sendRpc<any>('sessions.messages', {
        cli: get().selectedCli,
        sessionId: session.id,
        limit: 50,
        offset: 0,
        order: 'desc',
      });

      const rawList = Array.isArray(resp?.items)
        ? resp.items
        : Array.isArray(resp?.messages)
          ? resp.messages
          : [];

      if (rawList.length > 0) {
        // Reverse array so messages appear in ascending chronological order (oldest to latest)
        const msgs: RealMessageItem[] = [...rawList].reverse().map((m: any) => ({
          id: m.id,
          role: m.role || 'user',
          content: normalizeTextPayload(m.content),
          reasoning: m.reasoning !== undefined && m.reasoning !== null ? normalizeTextPayload(m.reasoning) : undefined,
          timestamp: m.timestamp || new Date().toISOString(),
          toolCalls: m.toolCalls,
          attachments: m.attachments,
        }));
        set({
          sessionMessages: msgs,
          messagesOffset: rawList.length,
          hasMoreMessages: Boolean(resp?.hasMore),
        });
      } else {
        set({ sessionMessages: [], hasMoreMessages: false });
      }

      // Check if the selected session has an active turn running on the daemon
      try {
        const statusRes = await mobileP2P.sendRpc<any>(
          'agent.status',
          { cli: get().selectedCli, sessionId: session.id },
          3000
        );
        if (statusRes?.isRunning) {
          set({ isSendingPrompt: true });
          get().subscribeToSessionStream(session.id);
        } else {
          set({ isSendingPrompt: false });
        }
      } catch {
        // ignore status check failure
      }
    } catch (err) {
      console.error('[DaemonStore] selectSession error:', err);
    } finally {
      set({ isLoadingMessages: false });
    }
  },

  createNewSession: () => {
    const previousWs = get().targetWorkspacePath || get().activeSession?.workspacePath || null;
    set({
      activeSession: null,
      targetWorkspacePath: previousWs,
      sessionMessages: [],
      sessionArtifacts: [],
      messagesOffset: 0,
      hasMoreMessages: false,
      isLoadingOlderMessages: false,
    });
  },

  reconcileActiveSession: async () => {
    const { activeSession, isSendingPrompt } = get();
    if (!activeSession) return;

    try {
      // 1. Check if the daemon host is still actively executing a turn for this session
      let isStillRunning = false;
      try {
        const statusRes = await mobileP2P.sendRpc<any>(
          'agent.status',
          { cli: get().selectedCli, sessionId: activeSession.id },
          4000
        );
        if (statusRes?.isRunning) {
          isStillRunning = true;
        }
      } catch {
        // If agent.status query times out or fails, proceed to message reconciliation
      }

      // 2. Query authoritative message history from daemon's disk transcript
      const resp = await mobileP2P.sendRpc<any>(
        'sessions.messages',
        {
          cli: get().selectedCli,
          sessionId: activeSession.id,
          limit: 50,
          offset: 0,
          order: 'desc',
        },
        8000
      );

      const rawList = Array.isArray(resp?.items)
        ? resp.items
        : Array.isArray(resp?.messages)
          ? resp.messages
          : [];

      if (rawList.length > 0) {
        const msgs: RealMessageItem[] = [...rawList].reverse().map((m: any) => ({
          id: m.id,
          role: m.role || 'user',
          content: normalizeTextPayload(m.content),
          reasoning: m.reasoning !== undefined && m.reasoning !== null ? normalizeTextPayload(m.reasoning) : undefined,
          timestamp: m.timestamp || new Date().toISOString(),
          toolCalls: m.toolCalls,
          attachments: m.attachments,
        }));

        set((state) => ({
          sessionMessages: msgs,
          messagesOffset: rawList.length,
          hasMoreMessages: Boolean(resp?.hasMore),
          isSendingPrompt: isStillRunning,
        }));
        if (isStillRunning) {
          activeSubscriptionSessionId = null;
          get().subscribeToSessionStream(activeSession.id);
        }
      } else if (!isStillRunning && isSendingPrompt) {
        set({ isSendingPrompt: false });
      } else if (isStillRunning) {
        set({ isSendingPrompt: true });
        activeSubscriptionSessionId = null;
        get().subscribeToSessionStream(activeSession.id);
      }

      get().fetchSessionArtifacts();
    } catch (err) {
      console.warn('[DaemonStore] reconcileActiveSession error:', err);
    }
  },

  subscribeToSessionStream: async (sessionId: string) => {
    if (!sessionId) return;
    if (activeSubscriptionSessionId === sessionId) {
      return;
    }
    activeSubscriptionSessionId = sessionId;

    try {
      console.log(`[DaemonStore] Subscribing to live session stream: ${sessionId}`);
      const res = await mobileP2P.sendRpc<any>(
        'agent.subscribe',
        { sessionId },
        0
      );

      if (res?.completed || res?.done) {
        if (get().activeSession?.id === sessionId) {
          set({ isSendingPrompt: false });
          get().reconcileActiveSession();
        }
      }
    } catch (err: any) {
      console.warn(`[DaemonStore] subscribeToSessionStream error for ${sessionId}:`, err);
      if (get().activeSession?.id === sessionId && mobileP2P.isConnected()) {
        set({ isSendingPrompt: false });
      }
    } finally {
      if (activeSubscriptionSessionId === sessionId) {
        activeSubscriptionSessionId = null;
      }
    }
  },

  loadOlderMessages: async () => {
    const { activeSession, messagesOffset, hasMoreMessages, isLoadingOlderMessages } = get();
    if (!activeSession || !hasMoreMessages || isLoadingOlderMessages) return;

    set({ isLoadingOlderMessages: true });
    try {
      const resp = await mobileP2P.sendRpc<any>('sessions.messages', {
        cli: get().selectedCli,
        sessionId: activeSession.id,
        limit: 50,
        offset: messagesOffset,
        order: 'desc',
      });

      const rawList = Array.isArray(resp?.items)
        ? resp.items
        : Array.isArray(resp?.messages)
          ? resp.messages
          : [];

      if (rawList.length > 0) {
        // Reverse older slice into ascending order
        const olderMsgs: RealMessageItem[] = [...rawList].reverse().map((m: any) => ({
          id: m.id,
          role: m.role || 'user',
          content: normalizeTextPayload(m.content),
          reasoning: m.reasoning !== undefined && m.reasoning !== null ? normalizeTextPayload(m.reasoning) : undefined,
          timestamp: m.timestamp || new Date().toISOString(),
          toolCalls: m.toolCalls,
          attachments: m.attachments,
        }));

        set((state) => {
          const existingIds = new Set(state.sessionMessages.map((m) => m.id).filter(Boolean));
          const filteredOlder = olderMsgs.filter((m) => !m.id || !existingIds.has(m.id));
          return {
            sessionMessages: [...filteredOlder, ...state.sessionMessages],
            messagesOffset: state.messagesOffset + rawList.length,
            hasMoreMessages: Boolean(resp?.hasMore),
            isLoadingOlderMessages: false,
          };
        });
      } else {
        set({ hasMoreMessages: false, isLoadingOlderMessages: false });
      }
    } catch (err) {
      console.error('[DaemonStore] loadOlderMessages error:', err);
      set({ isLoadingOlderMessages: false });
    }
  },

  uploadAttachment: async ({ name, base64, mimeType, targetPath, sessionId }) => {
    try {
      const activeSession = get().activeSession;
      const targetSessionId = sessionId || activeSession?.id;
      const resp = await mobileP2P.sendRpc<any>(
        'agent.upload_attachment',
        {
          sessionId: targetSessionId,
          name,
          base64,
          mimeType,
          targetPath,
        },
        60000
      );
      const resolvedPath = resp?.path || resp?.hostPath;
      if (resp && resolvedPath) {
        return {
          name: resp.name || resp.filename || name,
          path: resolvedPath,
          size: resp.size || 0,
          mimeType: resp.mimeType || mimeType,
        };
      }
      return null;
    } catch (err) {
      console.error('[DaemonStore] uploadAttachment failed:', err);
      return null;
    }
  },

  sendPrompt: async (promptText: string, attachments?: Array<{ name: string; path: string; uri?: string; mimeType?: string; size?: number }>) => {
    if (!promptText.trim() && (!attachments || attachments.length === 0)) return;

    if (!get().isNetworkOnline) {
      Alert.alert(
        'No Internet Connection',
        'Cannot send prompt while offline. Please check your network connection and try again.'
      );
      return;
    }

    const { activeSession, targetWorkspacePath, sessionConfig } = get();
    const effectiveCwd = activeSession?.workspacePath || targetWorkspacePath || undefined;

    const isNewSession = !activeSession;
    const targetSessionId = activeSession?.id || generateSessionId();

    if (isNewSession) {
      const cleanPath = (effectiveCwd || '').replace(/\\/g, '/');
      const parts = cleanPath.split('/').filter(Boolean);
      const workspaceName = parts.length > 0 ? parts[parts.length - 1] : 'default';
      const promptSnippet = promptText.trim() || (attachments?.[0]?.name ? `Attached: ${attachments[0].name}` : 'New session');
      const optimisticSession: RealSessionItem = {
        id: targetSessionId,
        title: promptSnippet.length > 80 ? `${promptSnippet.slice(0, 77)}...` : promptSnippet,
        workspacePath: effectiveCwd || '',
        workspaceName,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        messageCount: 1,
        model: sessionConfig.model || 'antigravity-runtime',
        status: 'running',
        pinned: false,
      };
      set((state) => ({
        activeSession: optimisticSession,
        sessions: [optimisticSession, ...state.sessions.filter((s) => s.id !== targetSessionId)],
      }));
    }

    // Optimistically append user message
    const userMsg: RealMessageItem = {
      role: 'user',
      content: promptText,
      timestamp: new Date().toISOString(),
      attachments: attachments && attachments.length > 0 ? attachments : undefined,
    };
    set((state) => ({
      sessionMessages: [...state.sessionMessages, userMsg],
      isSendingPrompt: true,
    }));

    try {
      const isCodex = get().selectedCli === 'codex';
      const rawModel = sessionConfig.model;
      const effectiveModel = isCodex && (rawModel?.startsWith('gemini') || rawModel?.startsWith('claude'))
        ? 'gpt-5.6-luna'
        : !isCodex && rawModel?.startsWith('gpt')
          ? 'gemini-3.8-flash-high'
          : rawModel;

      if (rawModel !== effectiveModel) {
        set((state) => ({
          sessionConfig: {
            ...state.sessionConfig,
            model: effectiveModel,
          },
        }));
      }

      const skipPermissions = sessionConfig.dangerouslySkipPermissions !== false;
      const runResult = await mobileP2P.sendRpc<any>('agent.run', {
        cli: get().selectedCli,
        options: {
          prompt: promptText,
          sessionId: targetSessionId,
          cwd: effectiveCwd,
          model: effectiveModel,
          effort: sessionConfig.effort,
          mode: sessionConfig.mode,
          dangerouslySkipPermissions: skipPermissions,
          search: sessionConfig.search,
          worktree: sessionConfig.worktree,
          sandbox: sessionConfig.sandbox,
          attachments,
        },
        attachments,
        prompt: promptText,
        sessionId: targetSessionId,
        cwd: effectiveCwd,
        model: effectiveModel,
        effort: sessionConfig.effort,
        mode: sessionConfig.mode,
        dangerouslySkipPermissions: skipPermissions,
        search: sessionConfig.search,
        worktree: sessionConfig.worktree,
        sandbox: sessionConfig.sandbox,
      });
      set({ isSendingPrompt: false });

      // If this was a built-in CLI command (/usage, /models, /mcp, etc.),
      // the result was already rendered in real-time in sessionMessages!
      // Do not re-query or wipe session messages.
      if (runResult?.isCommand) {
        return;
      }

      // Automatically re-sync messages from disk transcript once turn completes
      const actualSessionId = runResult?.sessionId || runResult?.result?.sessionId || targetSessionId;
      if (actualSessionId && actualSessionId !== targetSessionId) {
        set((state) => ({
          activeSession: state.activeSession ? { ...state.activeSession, id: actualSessionId } : null,
          sessions: state.sessions.map((s) => (s.id === targetSessionId ? { ...s, id: actualSessionId } : s)),
        }));
      }
      const resolvedSessionId = actualSessionId;
      if (resolvedSessionId) {
        const resp = await mobileP2P.sendRpc<any>('sessions.messages', {
          cli: get().selectedCli,
          sessionId: resolvedSessionId,
          limit: 50,
          offset: 0,
          order: 'desc',
        });
        const rawList = Array.isArray(resp?.items)
          ? resp.items
          : Array.isArray(resp?.messages)
            ? resp.messages
            : [];
        if (rawList.length > 0) {
          const msgs: RealMessageItem[] = [...rawList].reverse().map((m: any) => ({
            id: m.id,
            role: m.role || 'user',
            content: normalizeTextPayload(m.content),
            reasoning: m.reasoning !== undefined && m.reasoning !== null ? normalizeTextPayload(m.reasoning) : undefined,
            timestamp: m.timestamp || new Date().toISOString(),
            toolCalls: m.toolCalls,
            attachments: m.attachments,
          }));
          // Merge reasoning and ensure messages reflect disk state accurately
          set((state) => {
            const lastDiskMsg = msgs[msgs.length - 1];
            const currentMsgs = [...state.sessionMessages];
            const lastCurrentMsg = currentMsgs[currentMsgs.length - 1];
            if (
              lastDiskMsg &&
              lastCurrentMsg &&
              lastDiskMsg.role === 'assistant' &&
              lastCurrentMsg.role === 'assistant' &&
              lastDiskMsg.reasoning &&
              !lastCurrentMsg.reasoning
            ) {
              lastCurrentMsg.reasoning = lastDiskMsg.reasoning;
            }

            if (msgs.length >= state.sessionMessages.length) {
              return {
                sessionMessages: msgs,
                messagesOffset: rawList.length,
                hasMoreMessages: Boolean(resp?.hasMore),
              };
            }
            return { sessionMessages: currentMsgs };
          });
        }
      }

      if (isNewSession) {
        await get().fetchSessions();
      }
      get().fetchSessionArtifacts();
    } catch (err: any) {
      console.error('[DaemonStore] sendPrompt error:', err);
      const errMsg = err?.message || String(err);
      const isConnectionLoss =
        !mobileP2P.isConnected() ||
        errMsg.includes('timeout') ||
        errMsg.includes('No active connection') ||
        errMsg.includes('Connection closed') ||
        errMsg.includes('mid-flight');

      if (isConnectionLoss) {
        // Disconnected mid-flight: do not inject a permanent error card.
        // Instead, release lock and schedule background reconciliation with the host disk.
        activeSubscriptionSessionId = null;
        set({ isSendingPrompt: false });
        setTimeout(() => {
          get().reconcileActiveSession();
        }, 1200);
      } else {
        set((state) => ({
          sessionMessages: [
            ...state.sessionMessages,
            {
              id: `err_${Date.now()}`,
              role: 'assistant',
              content: `⚠️ Failed to execute turn: ${errMsg}`,
              timestamp: new Date().toISOString(),
            },
          ],
          isSendingPrompt: false,
        }));
      }
    }
  },

  cancelPrompt: async () => {
    const { activeSession, isSendingPrompt } = get();
    if (!isSendingPrompt) return false;

    set({ isCancellingPrompt: true });
    try {
      const targetSessionId = activeSession?.id;
      if (targetSessionId) {
        await mobileP2P.sendRpc('agent.cancel', { cli: get().selectedCli, sessionId: targetSessionId });
      }

      set((state) => ({
        isSendingPrompt: false,
        isCancellingPrompt: false,
        sessionMessages: [
          ...state.sessionMessages,
          {
            id: `cancel_${Date.now()}`,
            role: 'assistant',
            content: '⏹️ *Turn stopped by user.*',
            timestamp: new Date().toISOString(),
          },
        ],
      }));

      if (targetSessionId) {
        await get().fetchSessionArtifacts(targetSessionId);
      }
      return true;
    } catch (err) {
      console.error('[DaemonStore] cancelPrompt error:', err);
      set({ isSendingPrompt: false, isCancellingPrompt: false });
      return false;
    }
  },

  respondApproval: async (allowed: boolean) => {
    const { pendingApproval } = get();
    if (!pendingApproval) return;

    try {
      await mobileP2P.sendRpc('agent.approve', {
        approvalId: pendingApproval.id,
        requestId: pendingApproval.id,
        sessionId: pendingApproval.sessionId || get().activeSession?.id,
        allowed,
        allow: allowed,
      });

      // Record to audit trail
      set((state) => ({
        pendingApproval: null,
        decisionTrail: [
          {
            id: `dt_${Date.now()}`,
            command: pendingApproval.command,
            approved: allowed,
            timestamp: 'Just now',
            details: allowed ? 'Authorized by mobile operator' : 'Denied by mobile operator',
          },
          ...state.decisionTrail,
        ],
      }));
    } catch (err) {
      console.error('[DaemonStore] respondApproval error:', err);
      // Still update UI
      set((state) => ({
        pendingApproval: null,
        decisionTrail: [
          {
            id: `dt_${Date.now()}`,
            command: pendingApproval.command,
            approved: allowed,
            timestamp: 'Just now',
            details: allowed ? 'Authorized by mobile operator' : 'Denied by mobile operator',
          },
          ...state.decisionTrail,
        ],
      }));
    }
  },

  dismissPendingApproval: () => {
    set({ pendingApproval: null });
  },

  setPendingApproval: (approval: ApprovalRequest | null) => {
    set({ pendingApproval: approval });
  },

  pingHeartbeat: async () => {
    const start = Date.now();
    try {
      await mobileP2P.sendRpc('daemon.status');
      const rtt = `${Date.now() - start}ms`;
      set({ pingRtt: rtt });
    } catch {
      set({ pingRtt: 'error' });
    }
  },

  setServerEndpoints: async ({ apiUrl, gatewayUrl }: { apiUrl: string; gatewayUrl: string }) => {
    const cleanApi = apiUrl.trim().replace(/\/$/, '');
    const cleanGateway = gatewayUrl.trim().replace(/\/$/, '');
    await setStorageItem(STORAGE_KEY_API, cleanApi);
    await setStorageItem(STORAGE_KEY_GATEWAY, cleanGateway);
    set({ apiUrl: cleanApi, gatewayUrl: cleanGateway });

    try {
      mobileP2P.disconnect();
    } catch {
      // ignore
    }
    if (get().token) { await get().connectGateway(); }
  },

  resetServerEndpoints: async () => {
    await removeStorageItem(STORAGE_KEY_API);
    await removeStorageItem(STORAGE_KEY_GATEWAY);
    const defApi = envApiUrl && !isLocalhostOrLegacy(envApiUrl) ? envApiUrl.trim() : DEFAULT_DEPLOYED_GATEWAY_URL;
    const defGateway = envGatewayUrl && !isLocalhostOrLegacy(envGatewayUrl) ? envGatewayUrl.trim() : DEFAULT_DEPLOYED_GATEWAY_URL;
    set({ apiUrl: defApi, gatewayUrl: defGateway });
    try {
      mobileP2P.disconnect();
    } catch {
      // ignore
    }
    if (get().token) { await get().connectGateway(); }
  },

  testServerEndpoints: async (apiUrl: string, gatewayUrl: string): Promise<EndpointTestResult> => {
    const cleanApi = apiUrl.trim().replace(/\/$/, '');
    const cleanGateway = gatewayUrl.trim().replace(/\/$/, '');

    let apiOk = false;
    let apiLatencyMs: number | undefined;
    let apiError: string | undefined;

    let gatewayOk = false;
    let gatewayLatencyMs: number | undefined;
    let connectedDaemons: number | undefined;
    let gatewayError: string | undefined;

    // Test API (only if distinct from gateway)
    if (cleanApi && cleanApi !== cleanGateway) {
      const startApi = Date.now();
      try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 6000);
        const res = await fetch(`${cleanApi}/docs`, { method: 'GET', signal: controller.signal });
        clearTimeout(timeout);
        apiLatencyMs = Date.now() - startApi;
        apiOk = res.ok || res.status === 404 || res.status === 401;
      } catch (e: any) {
        apiError = e?.message || 'Connection failed';
      }
    } else {
      apiOk = true;
    }

    // Test Gateway
    const startGw = Date.now();
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 6000);
      const res = await fetch(`${cleanGateway}/health`, { method: 'GET', signal: controller.signal });
      clearTimeout(timeout);
      gatewayLatencyMs = Date.now() - startGw;
      if (res.ok) {
        const data = await res.json();
        gatewayOk = true;
        connectedDaemons = typeof data.connectedDaemons === 'number' ? data.connectedDaemons : 0;
      } else {
        gatewayOk = res.status < 500;
      }
    } catch (e: any) {
      gatewayError = e?.message || 'Connection failed';
    }

    return {
      apiOk,
      apiLatencyMs,
      apiError,
      gatewayOk,
      gatewayLatencyMs,
      connectedDaemons,
      gatewayError,
    };
  },

  checkNetwork: () => networkMonitor.checkConnectivity(),
}));
