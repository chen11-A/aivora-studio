export type RuntimeDepBuilderFileViolation = {
  package: string;
  file: string;
  matchedExclusion: string;
};

export type RuntimeDepBuilderAudit = {
  ok: boolean;
  configPath: string;
  exclusions: string[];
  electronLanguages: string[];
  excludedRequiredPackages: string[];
  excludedRequiredFiles: RuntimeDepBuilderFileViolation[];
  violations: string[];
  estimatedExcludedBytes: number;
  estimatedExcludedFiles: number;
};

export type RuntimeDepsReport = {
  ok: boolean;
  rootDir: string;
  builtArtifactsAnalyzed: boolean;
  builtArtifactFiles: string[];
  declaredDependencies: string[];
  runtimeImportsFromBuild: { main: string[]; preload: string[] };
  runtimeImportsFromSource: { main: string[]; preload: string[]; sourceFilesScanned: number };
  requiredRuntimePackages: string[];
  unusedRuntimeDependencies: string[];
  undeclaredRuntimePackages: string[];
  recommendedExclusions: string[];
  builderAudit: RuntimeDepBuilderAudit;
  violations: string[];
};

export function extractRuntimeSpecifiers(source: string): string[];
export function normalizePackageName(specifier: string): string | null;
export function parseElectronBuilderYaml(yamlContent: string): {
  files: string[];
  electronLanguages: string[];
};
export function globMatchesPath(pattern: string, relPath: string): boolean;
export function verifyBuilderConfig(options: {
  rootDir: string;
  builderConfigPath?: string;
  requiredRuntimePackages: string[];
  declaredDependencies: string[];
}): RuntimeDepBuilderAudit;
export function analyzeRuntimeDependencies(options?: {
  rootDir?: string;
  builderConfigPath?: string;
}): RuntimeDepsReport;
