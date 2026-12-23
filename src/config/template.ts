/** Starter sftp.json (JSONC) with a test and a live profile. */
export function configTemplate(folderName: string): string {
  const name = JSON.stringify(folderName);
  return `// SFTP settings for this folder. Comments and trailing commas are allowed.
// Keys work the same as in the old SFTP extension; new ones are marked (new).
{
  "name": ${name},
  "protocol": "sftp",            // "sftp" or "ftp"
  "host": "example.com",
  "port": 22,                    // 22 for sftp, 21 for ftp
  "username": "user",
  // Don't type the password here. "secret:<name>" means: ask once, then keep it in the
  // editor's secret storage. Or leave it out and use "privateKeyPath" / "agent".
  "password": ${JSON.stringify(`secret:sftp:${folderName}:default:password`)},
  // "privateKeyPath": "~/.ssh/id_ed25519",
  "remotePath": "/home/user/public_html",

  "uploadOnSave": false,
  "ignore": [".vscode", ".git", ".DS_Store", "node_modules"],

  // (new) Safety settings
  "checkBeforeOverwrite": true,  // ask before overwriting a file someone changed on the server
  "atomicUpload": true,          // upload to a temp name, then rename: visitors never see half a file
  "previewThreshold": 20,        // show the list before running more than this many changes

  // Pick the profile with "SFTP: Set Profile". Profile keys override the ones above.
  "defaultProfile": "test",
  "profiles": {
    "test": {
      "remotePath": "/home/user/test.example.com",
      "uploadOnSave": true,
    },
    "live": {
      "remotePath": "/home/user/public_html",
      "live": true,              // (new) shown in red; bulk uploads ask first
      "liveGuard": {
        "uploadOnSave": "ask",   // "allow", "ask" or "off"
        "watcher": "off",
        "bulk": "ask",
      },
      "deploy": {
        "allowedBranches": ["master"],  // (new) git deploys to live only from these branches
        "allowDelete": false,
      },
    },
  },
}
`;
}
