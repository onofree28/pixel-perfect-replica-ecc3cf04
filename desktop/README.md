# Lovable Chat Assistant Desktop

This desktop app is separate from the Chrome extension. It connects to GitHub with the device login, lists repositories, can create a private or public repository, and downloads the selected repository to a temporary folder only when the user requests a preview. The local preview runs beside the chat in the app. Download/install progress and process output remain visible, including when setup fails.

## Development

Requirements: Windows x64 and either Node.js/npm or Bun installed. The selected repository must contain a web project with a `package.json` and a `dev` script. Projects with `bun.lock` or `bun.lockb` use Bun when available; other projects use npm.

```powershell
cd desktop
npm install
npm start
```

Sign in to GitHub, choose or create a repository, then explicitly start its preview. New repositories can include an editable starter website that is ready to preview. Dependencies are installed only in the temporary copy, then the project's `dev` script starts on loopback. Only preview repositories you trust. Stopping the preview removes its temporary files.

## Build a Windows installer

```powershell
cd desktop
npm run dist
```

The installer is written to `desktop/installer-br/`.

## Current scope

The desktop app includes the conversational assistant, GitHub sign-in and repository creation, OpenRouter account login, proposal review, and local preview. The preview downloads an isolated temporary copy of the chosen GitHub revision and overlays pending edits; stopping it removes that copy. The extension remains its own product and does not embed WebContainers.
