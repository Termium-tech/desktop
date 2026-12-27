import { invoke, isTauri } from "./bridge";
import { useCallback, useEffect, useState } from "react";

// Only public data and an opaque revision token cross the native boundary.
export type VaultKey = {
  id: string;
  name: string;
  algorithm: string;
  publicKey: string;
  fingerprint: string;
  encrypted: boolean;
  revision: number[];
};

export function keyType(key: Pick<VaultKey, "algorithm">) {
  switch (key.algorithm) {
    case "ssh-ed25519":
      return "Ed25519";
    case "ssh-rsa":
      return "RSA";
    case "ssh-dss":
      return "DSA";
    default:
      return key.algorithm.replace("ecdsa-sha2-", "ECDSA ");
  }
}

export function useVaultKeys(active: boolean, revision?: unknown) {
  const [items, setItems] = useState<VaultKey[]>([]);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(active);
  const [attempt, setAttempt] = useState(0);
  const reload = useCallback(() => setAttempt((n) => n + 1), []);
  useEffect(() => {
    if (!active) return;
    let live = true;
    setError("");
    if (!isTauri()) {
      setLoading(false);
      return;
    }
    setLoading(true);
    void invoke<VaultKey[]>("vault_keys")
      .then((keys) => {
        if (live) setItems(keys);
      })
      .catch((e) => {
        if (live) setError(String(e));
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
  }, [active, revision, attempt]);
  return { items, error, loading, reload };
}
