![termium — SSH and SFTP for Windows and macOS](docs/images/termium.svg)

<p align="center">
  <a href="https://termium.tech"><strong>Website</strong></a> &nbsp; · &nbsp;
  <a href="https://github.com/Termium-tech/desktop/releases">Desktop releases</a> &nbsp; · &nbsp;
  <a href="https://github.com/Termium-tech/desktop/issues/new/choose">Feedback</a>
</p>

**termium** is a desktop SSH and SFTP client for Windows and macOS. Find a host, open a shell and browse files side by side. Connect directly to your servers and keep a local vault. Sign in to termium Cloud to sync an encrypted copy of your profiles, passwords and keys across devices.

![The two-pane file manager with a local directory and an SFTP session](docs/images/sftp.png)

<details>
<summary>Preview the terminal and host search</summary>

![SSH shell with highlighted log entries](docs/images/terminal.png)
![Host search in the desktop app](docs/images/hosts.png)

</details>

## Desktop components

- [SSH and SFTP](crates/ssh) handles sessions, host fingerprints, terminal streams and file transfers.
- [Local storage](crates/storage) keeps host profiles, credentials and reusable keys on the device.

Report security problems [privately](SECURITY.md). Use sample hosts and files in screenshots.
