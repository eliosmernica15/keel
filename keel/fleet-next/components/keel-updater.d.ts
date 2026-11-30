/* Contract exposed by desktop-app/preload.js via contextBridge.
   Present only inside the Electron desktop shell; absent in the browser. */

export type KeelUpdateState =
  | "idle"
  | "checking"
  | "available"
  | "downloading"
  | "verifying"
  | "installing"
  | "done"
  | "error";

export interface KeelUpdateStatus {
  state: KeelUpdateState;
  available?: boolean;
  version?: string;
  percent?: number;
  /** Safe, user-facing message. Never contains a token, path or URL. */
  message?: string;
  file?: string;
  size?: number;
  notes?: string;
}

export interface KeelUpdateInfo {
  available: boolean;
  version?: string;
  file?: string;
  size?: number;
  notes?: string;
}

export interface KeelUpdateResult {
  ok: boolean;
  message?: string;
}

declare global {
  interface Window {
    keelUpdater?: {
      check(): Promise<KeelUpdateInfo>;
      install(): Promise<KeelUpdateResult>;
      onStatus(callback: (status: KeelUpdateStatus) => void): () => void;
      getStatus(): Promise<KeelUpdateStatus>;
    };
  }
}
