# Guest links

Share a single thread with a teammate in their browser—no account required. Guests see messages and agent activity stream live, and any message they send waits for your approval before running.

## Prerequisites and sharing

- Enable **Settings → Labs → Guest links** on the host machine (turning it off pauses all active guest links on that machine).
- To keep guest links on your own network only, also enable **LAN-only guest links**. While it is on, new links use only the network address, links made through T3 Connect stop working, and creating a link fails if the server is not reachable from other devices on your network.
- Keep the host reachable for the guest in one of two ways:
  - Link the host to [T3 Connect](./remote-access.md) and keep it online while the guest uses the link.
  - Or run the host as the `t3` server (for example `t3 serve --lan`) on the same network as the guest. Without T3 Connect, the link opens only on that network and is not encrypted.

1. Open the thread's menu (or command palette / mobile long-press) and choose **Share with guest**.
2. Send the copied link to one person (works in one browser and expires after 24 hours).
3. Guest messages appear at the end of the thread (**Request** in the sidebar). Choose **Send** to run as a normal turn (in the thread's current permission mode—review text and files first) or **Dismiss**.

Choose **Stop sharing** anytime to revoke immediately. Archiving the thread or generating a new link also ends the link, as does unlinking T3 Connect for a link made through it.

## What guests can see and attach

- **Visible**: Thread messages, files, agent replies, images, reasoning, plans, questions, and command output. Anything the agent printed is visible—only share threads you're comfortable exposing.
- **Restricted**: No diffs, file browser, model switching, forking, reverting, or answering approvals/questions.
- **Attachments**: Up to 4 files (10 MB total) per message (PNG, JPEG, GIF, WebP images + other files), up to 20 MB total across pending unapproved messages. Dismissing or ending the link deletes pending files.
