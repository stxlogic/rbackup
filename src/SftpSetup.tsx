import { useState } from "react";
import { sftpRepository } from "./profiles";

export default function SftpSetup({ useLocation }: { useLocation: (location: string) => void }) {
  const [host, setHost] = useState("");
  const [username, setUsername] = useState("");
  const [port, setPort] = useState("");
  const [path, setPath] = useState("");
  const location = sftpRepository(host, username, port, path);

  return <form onSubmit={event => {
    event.preventDefault();
    if (location) useLocation(location);
  }}>
    <div className="form-grid">
      <label>SSH host<input required value={host} onChange={event => setHost(event.target.value)} placeholder="backup.example.com" spellCheck={false} /></label>
      <label>SSH username (optional)<input value={username} onChange={event => setUsername(event.target.value)} spellCheck={false} /></label>
      <label>SSH port (optional)<input inputMode="numeric" value={port} onChange={event => setPort(event.target.value)} /></label>
      <label>Remote repository path<input required value={path} onChange={event => setPath(event.target.value)} placeholder="/srv/backups/restic" spellCheck={false} /></label>
    </div>
    {host.trim() && path.trim() && !location && <p className="result-error">Enter a hostname, SSH alias, IPv4 address, or bracketed IPv6 address. If specified, the port must be between 1 and 65535.</p>}
    <button type="submit" disabled={!location}>Use SFTP location</button>
  </form>;
}
