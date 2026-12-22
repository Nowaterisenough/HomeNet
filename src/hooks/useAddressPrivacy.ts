import { useEffect, useState } from "react";
import type { RuntimeStatus } from "../types";

const key = "homenet:conceal";

function readConcealed() {
  try {
    return localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}

// Both the menu bar and the main window display the same public addresses.
export function useAddressPrivacy() {
  const [concealed, setConcealed] = useState(readConcealed);
  useEffect(() => {
    function sync(event: StorageEvent) {
      if (event.key === key || event.key === null)
        setConcealed(readConcealed());
    }
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, []);

  function toggleAddresses() {
    setConcealed(!concealed);
    try {
      localStorage.setItem(key, concealed ? "0" : "1");
    } catch {
      // Keep the setting in memory if storage is disabled.
    }
  }
  return { concealed, toggleAddresses };
}

export function maskAddresses(message: string, status?: RuntimeStatus) {
  return [status?.public_ipv4, status?.public_ipv6].reduce<string>(
    (text, value) =>
      value?.trim() ? text.split(value.trim()).join("••••") : text,
    message,
  );
}
