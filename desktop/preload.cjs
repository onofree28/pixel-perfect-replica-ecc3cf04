const { contextBridge, ipcRenderer } = require("electron");

function subscribe(channel, callback) {
  const listener = (_event, value) => callback(value);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld("desktopApp", {
  getAppVersion: () => ipcRenderer.invoke("app:version"),
  loadAssistantState: () => ipcRenderer.invoke("assistant:load"),
  saveAssistantState: (state) => ipcRenderer.invoke("assistant:save", state),
  githubStatus: () => ipcRenderer.invoke("github:status"),
  connectGitHub: () => ipcRenderer.invoke("github:login"),
  disconnectGitHub: () => ipcRenderer.invoke("github:logout"),
  githubRequest: (path, method, body) =>
    ipcRenderer.invoke("github:request", { path, method, body }),
  listRepositories: () => ipcRenderer.invoke("github:repos"),
  createRepository: (details) => ipcRenderer.invoke("github:create-repo", details),
  selectRepository: (repository) => ipcRenderer.invoke("github:select-repo", repository),
  readWorkingFiles: (input) => ipcRenderer.invoke("workspace:read-working-files", input),
  saveWorkingChanges: (input) => ipcRenderer.invoke("workspace:save-working-changes", input),
  restoreWorkingChanges: (input) => ipcRenderer.invoke("workspace:restore-working-changes", input),
  getWorkspaceLocation: () => ipcRenderer.invoke("workspace:location"),
  openWorkspaceFolder: (repo) => ipcRenderer.invoke("workspace:open", repo),
  chooseWorkspaceLocation: () => ipcRenderer.invoke("workspace:choose-location"),
  openRouterLogin: () => ipcRenderer.invoke("openrouter:login"),
  connectIntegration: (id) => ipcRenderer.invoke("integration:connect", id),
  integrationStatus: (id) => ipcRenderer.invoke("integration:status", id),
  codexStatus: (input) => ipcRenderer.invoke("codex:status", input),
  codexInstall: () => ipcRenderer.invoke("codex:install"),
  codexLogin: (input) => ipcRenderer.invoke("codex:login", input),
  codexStartThread: (input) => ipcRenderer.invoke("codex:thread:start", input),
  codexSendPrompt: (input) => ipcRenderer.invoke("codex:turn:start", input),
  codexRunChat: (input) => ipcRenderer.invoke("codex:chat:run", input),
  codexRespondApproval: (input) => ipcRenderer.invoke("codex:approval:respond", input),
  onCodexEvent: (callback) => subscribe("codex:event", callback),
  disconnectIntegration: (id) => ipcRenderer.invoke("integration:disconnect", id),
  callIntegrationTool: (integration, name, args) =>
    ipcRenderer.invoke("integration:call", { integration, name, arguments: args }),
  providerRequest: (input) => ipcRenderer.invoke("provider:request", input),
  searchStockImages: (query) => ipcRenderer.invoke("assets:search-stock", query),
  downloadStockImage: (url) => ipcRenderer.invoke("assets:download-stock", url),
  searchStockVideos: (query) => ipcRenderer.invoke("assets:search-videos", query),
  downloadStockVideo: (url) => ipcRenderer.invoke("assets:download-video", url),
  cancelProviderRequest: (id) => ipcRenderer.send("provider:cancel", id),
  startPreview: (input) => ipcRenderer.invoke("preview:start", input),
  updatePreview: (input) => ipcRenderer.invoke("preview:update", input),
  setPreviewSelectionMode: (enabled) => ipcRenderer.invoke("preview:selection-mode", enabled),
  verifyProjectChanges: (input) => ipcRenderer.invoke("project:verify-changes", input),
  stopPreview: () => ipcRenderer.invoke("preview:stop"),
  openPreview: () => ipcRenderer.invoke("preview:open"),
  onDeviceCode: (callback) => subscribe("github:device", callback),
  onPreviewStatus: (callback) => subscribe("preview:status", callback),
  onPreviewOutput: (callback) => subscribe("preview:output", callback),
  onPreviewUrl: (callback) => subscribe("preview:url", callback),
  onPreviewReload: (callback) => subscribe("preview:reload", callback),
  onVerificationStatus: (callback) => subscribe("verification:status", callback),
});
