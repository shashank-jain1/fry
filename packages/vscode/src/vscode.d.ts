/**
 * The part of the VS Code extension API this extension uses, declared here so the build needs
 * no @types/vscode. VS Code provides the module at run time. Shapes follow vscode.d.ts 1.90.
 */
declare module "vscode" {
  export interface Disposable {
    dispose(): unknown;
  }
  export interface Event<T> {
    (listener: (e: T) => unknown): Disposable;
  }
  export interface Uri {
    readonly fsPath: string;
    readonly scheme: string;
    toString(): string;
  }
  export const Uri: {
    joinPath(base: Uri, ...segments: string[]): Uri;
    file(path: string): Uri;
    parse(value: string): Uri;
  };
  export interface ExtensionContext {
    readonly subscriptions: Disposable[];
    readonly extensionUri: Uri;
  }
  export interface Webview {
    options: { enableScripts?: boolean; localResourceRoots?: readonly Uri[] };
    html: string;
    readonly cspSource: string;
    asWebviewUri(uri: Uri): Uri;
    postMessage(message: unknown): Thenable<boolean>;
    onDidReceiveMessage: Event<unknown>;
  }
  export interface WebviewView {
    readonly webview: Webview;
    readonly visible: boolean;
    onDidDispose: Event<void>;
    onDidChangeVisibility: Event<void>;
    show(preserveFocus?: boolean): void;
  }
  export interface WebviewViewProvider {
    resolveWebviewView(view: WebviewView, context: unknown, token: unknown): void | Thenable<void>;
  }
  export interface WorkspaceFolder {
    readonly uri: Uri;
    readonly name: string;
  }
  export interface WorkspaceConfiguration {
    get<T>(section: string, defaultValue: T): T;
  }
  export namespace workspace {
    const workspaceFolders: readonly WorkspaceFolder[] | undefined;
    function getConfiguration(section?: string): WorkspaceConfiguration;
  }
  export namespace window {
    function registerWebviewViewProvider(viewId: string, provider: WebviewViewProvider, options?: { webviewOptions?: { retainContextWhenHidden?: boolean } }): Disposable;
    function showInformationMessage(message: string, ...items: string[]): Thenable<string | undefined>;
    function showWarningMessage(message: string, ...items: string[]): Thenable<string | undefined>;
  }
  export namespace commands {
    function registerCommand(command: string, callback: (...args: unknown[]) => unknown): Disposable;
    function executeCommand(command: string, ...rest: unknown[]): Thenable<unknown>;
  }
  export namespace env {
    function openExternal(target: Uri): Thenable<boolean>;
  }
}

interface Thenable<T> extends PromiseLike<T> {}
