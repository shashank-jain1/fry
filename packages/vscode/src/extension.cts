/**
 * Fry in VS Code (Phase 7 §11): a webview in the side bar, driving `fry acp` in the workspace
 * folder. This entry is CommonJS because VS Code loads extensions with require; the ACP client
 * is an ES module and is imported when the view first opens.
 */
import crypto = require("node:crypto");
import vscode = require("vscode");

type ClientModule = typeof import("./client.js");
type Client = InstanceType<ClientModule["FryClient"]>;

/** Messages from the webview. */
type FromView =
  | { type: "ready" }
  | { type: "prompt"; text: string }
  | { type: "cancel" }
  | { type: "answer"; id: number; optionId?: string }
  | { type: "mode"; id: string }
  | { type: "new" }
  | { type: "open"; url: string };

class FryView implements vscode.WebviewViewProvider {
  private view: vscode.WebviewView | undefined;
  private client: Client | undefined;

  constructor(private readonly context: vscode.ExtensionContext) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    const media = vscode.Uri.joinPath(this.context.extensionUri, "media");
    view.webview.options = { enableScripts: true, localResourceRoots: [media] };
    view.webview.html = this.html(view.webview, media);
    view.webview.onDidReceiveMessage((m) => void this.onMessage(m as FromView));
    view.onDidDispose(() => {
      this.client?.dispose();
      this.client = undefined;
      this.view = undefined;
    });
  }

  private async ensureClient(): Promise<Client> {
    if (this.client) return this.client;
    const { FryClient, spawnFry } = (await import("./client.js")) as ClientModule;
    const config = vscode.workspace.getConfiguration("fry");
    const program = config.get<string>("path", "fry") || "fry";
    const model = config.get<string>("model", "");
    const mode = config.get<string>("mode", "");
    const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? process.cwd();
    const args = [...(model ? ["--model", model] : []), ...(mode ? ["--mode", mode] : [])];
    const client: Client = new FryClient({
      cwd: folder,
      connect: () => spawnFry(program, args, folder),
      onChange: (state) => void this.view?.webview.postMessage({ type: "state", state }),
      onPermission: (request) => {
        // The card is in the view; a notification helps when the view is hidden.
        if (this.view?.visible) return;
        const names = request.options.map((o) => o.name);
        void vscode.window.showInformationMessage(`Fry: ${request.title}`, ...names).then((picked) => {
          const option = request.options.find((o) => o.name === picked);
          if (option) client.answer(request.id, option.optionId);
          else this.view?.show(true);
        });
      },
    });
    this.client = client;
    void client.start();
    return client;
  }

  private async onMessage(m: FromView): Promise<void> {
    const client = await this.ensureClient();
    switch (m.type) {
      case "ready":
        void this.view?.webview.postMessage({ type: "state", state: client.state });
        break;
      case "prompt":
        void client.prompt(m.text);
        break;
      case "cancel":
        client.cancel();
        break;
      case "answer":
        client.answer(m.id, m.optionId);
        break;
      case "mode":
        void client.setMode(m.id);
        break;
      case "new":
        void this.newSession();
        break;
      case "open":
        // Links in replies open in the browser; only http and https.
        if (/^https?:\/\//.test(m.url)) void vscode.env.openExternal(vscode.Uri.parse(m.url));
        break;
    }
  }

  async newSession(): Promise<void> {
    const client = await this.ensureClient();
    if (client.state.busy) client.cancel();
    if (client.state.status === "failed") return client.restart();
    await client.newSession();
  }

  async restart(): Promise<void> {
    const client = await this.ensureClient();
    await client.restart();
  }

  private html(webview: vscode.Webview, media: vscode.Uri): string {
    const nonce = crypto.randomBytes(16).toString("base64");
    const script = webview.asWebviewUri(vscode.Uri.joinPath(media, "out", "vscode", "src", "webview", "view.js"));
    const style = webview.asWebviewUri(vscode.Uri.joinPath(media, "view.css"));
    const csp = [`default-src 'none'`, `img-src ${webview.cspSource} data:`, `style-src ${webview.cspSource}`, `script-src 'nonce-${nonce}' ${webview.cspSource}`].join("; ");
    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="${style.toString()}">
<title>Fry</title>
</head>
<body>
<script type="module" nonce="${nonce}" src="${script.toString()}"></script>
</body>
</html>`;
  }
}

function activate(context: vscode.ExtensionContext): void {
  const view = new FryView(context);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider("fry.chat", view, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.commands.registerCommand("fry.newSession", () => view.newSession()),
    vscode.commands.registerCommand("fry.restart", () => view.restart()),
  );
}

function deactivate(): void {}

export = { activate, deactivate };
