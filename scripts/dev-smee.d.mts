export interface SmeeLaunchSpec {
  command: string;
  args: string[];
  targetUrl: string;
  port: number;
}

export interface BuildSmeeLaunchOptions {
  env?: Readonly<Record<string, string | undefined>>;
  envFileContent?: string;
  smeeBinPath?: string | undefined;
  npxCliPath?: string | undefined;
  execPath?: string;
}

export function parseDotEnv(content: string): Record<string, string>;
export function validateSmeeUrl(rawUrl: string | undefined): string;
export function validatePort(rawPort: string | undefined): number;
export function resolveLocalSmeeBin(): string | undefined;
export function resolveNpxCliPath(
  execPath?: string,
  platform?: NodeJS.Platform,
): string | undefined;
export function buildSmeeLaunchSpec(options?: BuildSmeeLaunchOptions): SmeeLaunchSpec;
