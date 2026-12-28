"use client";

import { useState } from "react";
import { Copy, Eye, EyeOff } from "lucide-react";
import { copyToClipboard } from "./client";

/** The building's Wi-Fi name and password, hidden until tapped, with copy buttons. */
export function WifiDetails({ name, password }: { name: string; password: string }) {
  const [shown, setShown] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  const copy = async (label: string, value: string) => {
    await copyToClipboard(value);
    setCopied(label);
    setTimeout(() => setCopied(null), 1800);
  };
  return (
    <div className="wifi">
      <div className="wifi-row">
        <span className="small">Network name</span>
        <strong>{name}</strong>
        <button type="button" className="icon-btn small-btn" aria-label="Copy network name" onClick={() => copy("name", name)}>
          <Copy size={18} />
        </button>
      </div>
      <div className="wifi-row">
        <span className="small">Password</span>
        <strong className="mono">{shown ? password : "•".repeat(Math.min(password.length, 12))}</strong>
        <span style={{ display: "flex" }}>
          <button type="button" className="icon-btn small-btn" aria-label={shown ? "Hide password" : "Show password"} onClick={() => setShown(!shown)}>
            {shown ? <EyeOff size={18} /> : <Eye size={18} />}
          </button>
          <button type="button" className="icon-btn small-btn" aria-label="Copy password" onClick={() => copy("password", password)}>
            <Copy size={18} />
          </button>
        </span>
      </div>
      <p className="small" role="status" style={{ minHeight: 18 }}>
        {copied ? `Copied the ${copied === "name" ? "network name" : "password"}.` : "Please don't share the password outside your household."}
      </p>
    </div>
  );
}
