export interface WebHostBridgeHandle {
  call(name: string, args?: unknown): unknown;
  post(name: string, args?: unknown): void;
}

export declare function resumeAudioContextIfNeeded(playerLike: unknown): void;
export declare function createHost(player: unknown): Promise<WebHostBridgeHandle>;
