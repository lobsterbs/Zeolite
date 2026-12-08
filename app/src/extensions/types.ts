

export type ExtensionId = string;


export type ExtensionState =
  | "installing"
  | "installed"
  | "starting"
  | "running"
  | "stopping"
  | "disabled"
  | "uninstalled"
  | "error";

export interface ContentScriptSpec {
  matches: string[];
  exclude_matches: string[];
  include_globs: string[];
  exclude_globs: string[];
  js: string[];
  css: string[];
  run_at: "document_start" | "document_end" | "document_idle";
  all_frames: boolean;
  match_about_blank: boolean;
}

export interface BackgroundSpec {
  scripts: string[];
  page: string | null;
  
  serviceWorker: string | null;
  persistent: boolean;
}

export interface ActionSpec {
  kind: "action" | "browser_action" | "page_action";
  defaultPopup: string | null;
  defaultTitle: string | null;
  defaultIcon: Record<string, string>;
  badgeText: string | null;
  badgeBackgroundColor: string | null;
  enabled: boolean;
}

export interface OptionsSpec {
  page: string;
  openInTab: boolean;
}

export interface ExternallyConnectableSpec {
  ids: string[];
  matches: string[];
}

export interface SidebarActionSpec {
  defaultPanel: string | null;
  defaultTitle: string | null;
  defaultIcon: Record<string, string>;
}


export interface DnrRulesetSpec {
  id: string;
  path: string;
  enabled: boolean;
}

export interface DnrManifestSpec {
  ruleResources: DnrRulesetSpec[];
}

export interface ThemeSpec {
  colors: Record<string, unknown>;
  images: Record<string, unknown>;
}

export interface ExtensionRecord {
  id: ExtensionId;
  name: string;
  version: string;
  manifestVersion: 2 | 3;
  manifest: Record<string, unknown>;
  geckoId: string | null;
  
  geckoMinVersion?: string | null;
  geckoMaxVersion?: string | null;
  
  theme?: ThemeSpec | null;
  dictionaries?: Record<string, string> | null;
  permissions: string[];
  hostPermissions: string[];
  optionalPermissions: string[];
  contentScripts: ContentScriptSpec[];
  background: BackgroundSpec | null;
  action: ActionSpec | null;
  options: OptionsSpec | null;
  
  devtoolsPage?: string | null;
  icons: Record<string, string>;
  webAccessibleResources: string[];
  
  webAccessibleScoped: Array<{
    resources: string[];
    matches: string[];
    extensionIds?: string[];
    useDynamicUrl?: boolean;
  }>;
  externallyConnectable: ExternallyConnectableSpec | null;
  commands: Record<string, unknown>;
  contentSecurityPolicy: string | null;
  sidebarAction: SidebarActionSpec | null;
  
  declarativeNetRequest: DnrManifestSpec | null;
  state: ExtensionState;
  enabled: boolean;
  installTime: number;
  lastError: string | null;
  unsupportedFields: string[];
  warnings: string[];
}
