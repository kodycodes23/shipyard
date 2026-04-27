import { EventEmitter } from "events";
import { copyFile, cp, mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import path from "path";
import { ChildProcess, spawn, spawnSync } from "child_process";
import fs from "fs";
import http from "http";
import https from "https";
import AdmZip from "adm-zip";
import { DeploymentStatus } from "@prisma/client";
import { prisma } from "../lib/prisma";

export const deploymentEvents = new EventEmitter();
const deploymentUpstreams = new Map<string, string>();
const deploymentLiveUrls = new Map<string, string>();
const caddyAdminUrl = process.env.CADDY_ADMIN_URL || "http://caddy:2019";
const caddyAdminFallbackUrl = process.env.CADDY_ADMIN_FALLBACK_URL || "http://localhost:2019";
const appRoutePrefix = process.env.APP_ROUTE_PREFIX || "/app";
const publicBaseUrl = process.env.PUBLIC_BASE_URL || "http://localhost";
const deploymentDockerNetwork = process.env.DEPLOYMENT_DOCKER_NETWORK || "brimble-net";
const deploymentHostSuffix = process.env.DEPLOYMENT_HOST_SUFFIX || ".localhost";
const deploymentPreferredIngress = (process.env.DEPLOYMENT_PREFERRED_INGRESS || "host").toLowerCase();

type CommandResult = {
  code: number;
  stdout: string;
  stderr: string;
};

type RunCommandOptions = {
  timeoutMs?: number;
  heartbeatMs?: number;
  heartbeatMessage?: (elapsedMs: number) => string;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
};

const buildTimeoutMs = Number(process.env.BUILD_TIMEOUT_MS || 20 * 60 * 1000);
const buildHeartbeatMs = Number(process.env.BUILD_HEARTBEAT_MS || 30 * 1000);
const railpackBuildRetries = Number(process.env.RAILPACK_BUILD_RETRIES || 3);
const railpackBuildRetryDelayMs = Number(process.env.RAILPACK_BUILD_RETRY_DELAY_MS || 15000);
const buildkitBootstrapRetries = Number(process.env.BUILDKIT_BOOTSTRAP_RETRIES || 3);
const buildkitBootstrapRetryDelayMs = Number(process.env.BUILDKIT_BOOTSTRAP_RETRY_DELAY_MS || 10000);
const railpackMisePrefetchEnabled = (process.env.RAILPACK_MISE_PREFETCH_ENABLED || "true") === "true";
const railpackMiseVersion = process.env.RAILPACK_MISE_VERSION || "2026.3.17";
const railpackMisePrefetchRetries = Number(process.env.RAILPACK_MISE_PREFETCH_RETRIES || 3);
const railpackMisePrefetchRetryDelayMs = Number(process.env.RAILPACK_MISE_PREFETCH_RETRY_DELAY_MS || 5000);
const railpackMisePrefetchTimeoutMs = Number(process.env.RAILPACK_MISE_PREFETCH_TIMEOUT_MS || 300000);
const railpackMisePrefetchHeartbeatMs = Number(process.env.RAILPACK_MISE_PREFETCH_HEARTBEAT_MS || 10000);
const railpackMiseDownloadUrl = process.env.RAILPACK_MISE_DOWNLOAD_URL || "";
const railpackMiseLocalZipPath = process.env.RAILPACK_MISE_ZIP_PATH || "";
const railpackMiseLocalBinaryPath = process.env.RAILPACK_MISE_BINARY_PATH || "";
const deploymentAutoCleanupEnabled = (process.env.DEPLOYMENT_AUTOCLEANUP_ENABLED || "true") === "true";
const deploymentAutoCleanupKeepCount = Math.max(1, Number(process.env.DEPLOYMENT_AUTOCLEANUP_KEEP_COUNT || 8));
const activeCommands = new Map<string, ChildProcess>();
const canceledDeployments = new Set<string>();
let ensureMiseInstallPromise: Promise<void> | null = null;

class DeploymentCanceledError extends Error {
  constructor() {
    super("Deployment canceled by user.");
    this.name = "DeploymentCanceledError";
  }
}

export function isDeploymentCanceledError(error: unknown): boolean {
  return error instanceof DeploymentCanceledError;
}

function isErrnoException(value: unknown): value is NodeJS.ErrnoException {
  return typeof value === "object" && value !== null && "code" in value;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function removeWithRetry(targetPath: string, recursive = false, retries = 5): Promise<void> {
  for (let attempt = 1; attempt <= retries; attempt += 1) {
    try {
      await rm(targetPath, { force: true, recursive });
      return;
    } catch (error) {
      if (!isErrnoException(error)) {
        throw error;
      }

      const isLockError = error.code === "EBUSY" || error.code === "EPERM";
      if (!isLockError || attempt === retries) {
        throw error;
      }

      await sleep(300 * attempt);
    }
  }
}

async function collectHtmlFiles(rootDir: string): Promise<string[]> {
  const htmlFiles: string[] = [];
  const entries = await readdir(rootDir, { withFileTypes: true });

  for (const entry of entries) {
    const fullPath = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      htmlFiles.push(...(await collectHtmlFiles(fullPath)));
      continue;
    }

    if (entry.isFile() && entry.name.toLowerCase().endsWith(".html")) {
      htmlFiles.push(fullPath);
    }
  }

  return htmlFiles;
}

async function rewriteStaticHtmlAssetPaths(siteRootDir: string, appendLog: (text: string) => void): Promise<void> {
  const htmlFiles = await collectHtmlFiles(siteRootDir);
  let rewrites = 0;

  for (const htmlFile of htmlFiles) {
    const html = await readFile(htmlFile, "utf8");
    const updated = html.replace(/\b(src|href)=(["'])\/(?!\/)/g, "$1=$2./");

    if (updated !== html) {
      await writeFile(htmlFile, updated, "utf8");
      rewrites += 1;
    }
  }

  if (rewrites > 0) {
    appendLog(`Adjusted ${rewrites} HTML file(s) to use relative asset paths for /app-prefixed serving.\n`);
  }
}

async function copyResolvedFile(sourcePath: string, destinationPath: string): Promise<void> {
  let resolvedSource = sourcePath;

  try {
    resolvedSource = await realpath(sourcePath);
  } catch {
    // If realpath fails, fall back to the provided source path.
  }

  await copyFile(resolvedSource, destinationPath);
}

function emitLog(deploymentId: string, text: string): void {
  deploymentEvents.emit("log", { id: deploymentId, text });
}

function isTransientRailpackBootstrapError(message: string): boolean {
  const normalized = message.toLowerCase();
  const transientHints = [
    "wsarecv",
    "forcibly closed",
    "connection reset",
    "timed out",
    "tls handshake",
    "failed to download",
    "failed to ensure mise is installed",
  ];

  return transientHints.some((hint) => normalized.includes(hint));
}

function isBuildkitRelatedError(message: string): boolean {
  const normalized = message.toLowerCase();
  const hints = [
    "buildkit_host",
    "failed to get buildkit information",
    "no such object: buildkit",
    "failed to start buildkit daemon",
    "unable to find image 'moby/buildkit",
  ];

  return hints.some((hint) => normalized.includes(hint));
}

function isRailpackImageFetchError(message: string): boolean {
  const normalized = message.toLowerCase();
  const hints = [
    "x509: certificate signed by unknown authority",
    "pkg-containers.githubusercontent.com",
    "ghcr.io/railwayapp/railpack",
    "unrecognized image format",
    "failed to load cache key",
  ];

  return hints.some((hint) => normalized.includes(hint));
}

function getRailpackMiseCacheDir(): string {
  const configured = process.env.RAILPACK_MISE_CACHE_DIR;
  if (configured) {
    return configured;
  }

  const systemDrive = process.env.SystemDrive || "C:";
  return path.join(systemDrive, "tmp", "railpack", "mise");
}

function getRailpackMiseCacheDirs(): string[] {
  const configured = getRailpackMiseCacheDir();
  const railpackDefault = path.resolve("/tmp/railpack/mise");
  return Array.from(new Set([configured, railpackDefault]));
}

function getMiseBinaryFileNames(version: string): string[] {
  // Railpack expects mise-<version>.exe based on its installer implementation.
  // Keep v-prefixed variant for backward compatibility with previously seeded files.
  return [`mise-${version}.exe`, `mise-v${version}.exe`];
}

function isMiseBinaryVersionMatch(binaryPath: string, expectedVersion: string): boolean {
  const result = spawnSync(binaryPath, ["--version"], {
    encoding: "utf8",
    windowsHide: true,
  });

  const combined = `${result.stdout || ""}\n${result.stderr || ""}`;
  return combined.includes(expectedVersion);
}

function getMiseAssetName(version: string): string {
  const arch = process.arch === "arm64" ? "arm64" : "x64";
  return `mise-v${version}-windows-${arch}.zip`;
}

function getPrefetchRunOptions(): RunCommandOptions {
  return {
    timeoutMs: railpackMisePrefetchTimeoutMs,
    heartbeatMs: railpackMisePrefetchHeartbeatMs,
    heartbeatMessage: (elapsedMs) =>
      `Mise preload download still running (${Math.round(elapsedMs / 1000)}s elapsed)...`,
  };
}

async function downloadWithPowerShell(downloadUrl: string, outputPath: string, appendLog: (text: string) => void): Promise<void> {
  const escapePs = (value: string) => value.replace(/'/g, "''");
  const psScript = [
    "$ProgressPreference = 'SilentlyContinue'",
    "[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12",
    `$url = '${escapePs(downloadUrl)}'`,
    `$out = '${escapePs(outputPath)}'`,
    "Invoke-WebRequest -Uri $url -OutFile $out -UseBasicParsing",
  ].join("; ");

  const result = await runCommand(
    "powershell",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", psScript],
    "system",
    false,
    appendLog,
    getPrefetchRunOptions()
  );

  if (result.code !== 0) {
    const reason = (result.stderr || result.stdout || "Unknown download error")
      .trim()
      .replace(/\s+/g, " ");
    throw new Error(`PowerShell downloader failed: ${reason}`);
  }
}

async function downloadWithCurl(downloadUrl: string, outputPath: string, appendLog: (text: string) => void): Promise<void> {
  const result = await runCommand(
    process.platform === "win32" ? "curl.exe" : "curl",
    ["-fsSL", "--retry", "3", "--retry-all-errors", "-o", outputPath, downloadUrl],
    "system",
    false,
    appendLog,
    getPrefetchRunOptions()
  );

  if (result.code !== 0) {
    const reason = (result.stderr || result.stdout || "Unknown download error")
      .trim()
      .replace(/\s+/g, " ");
    throw new Error(`curl downloader failed: ${reason}`);
  }
}

async function downloadMiseArchive(downloadUrl: string, outputPath: string, appendLog: (text: string) => void): Promise<void> {
  if (process.platform === "win32") {
    try {
      await downloadWithPowerShell(downloadUrl, outputPath, appendLog);
      return;
    } catch (psError) {
      const psMessage = psError instanceof Error ? psError.message : String(psError);
      appendLog(`PowerShell download failed (${psMessage}). Trying curl.exe...\n`);

      try {
        await downloadWithCurl(downloadUrl, outputPath, appendLog);
        return;
      } catch (curlError) {
        const curlMessage = curlError instanceof Error ? curlError.message : String(curlError);
        throw new Error(`All downloaders failed. PowerShell: ${psMessage}; curl: ${curlMessage}`);
      }
    }
  }

  await downloadWithCurl(downloadUrl, outputPath, appendLog);
}

async function seedMiseFromLocalZip(zipPath: string, binaryPaths: string[]): Promise<void> {
  const extractDir = path.join(path.dirname(binaryPaths[0]), `extract-local-${Date.now()}`);
  try {
    const archive = new AdmZip(zipPath);
    archive.extractAllTo(extractDir, true);

    const foundMise = await findFileRecursive(extractDir, "mise.exe");
    if (!foundMise) {
      throw new Error(`Could not find mise.exe in ${zipPath}`);
    }

    for (const binaryPath of binaryPaths) {
      await mkdir(path.dirname(binaryPath), { recursive: true });
      await copyResolvedFile(foundMise, binaryPath);
    }
  } finally {
    try {
      await removeWithRetry(extractDir, true);
    } catch {
      // ignore cleanup failure
    }
  }
}

async function trySeedMiseFromLocalSources(binaryPaths: string[], appendLog: (text: string) => void): Promise<boolean> {
  if (railpackMiseLocalZipPath && fs.existsSync(railpackMiseLocalZipPath)) {
    await seedMiseFromLocalZip(railpackMiseLocalZipPath, binaryPaths);
    appendLog(`Seeded Mise from local zip ${railpackMiseLocalZipPath}.\n`);
    return true;
  }

  if (railpackMiseLocalBinaryPath && fs.existsSync(railpackMiseLocalBinaryPath)) {
    for (const binaryPath of binaryPaths) {
      await mkdir(path.dirname(binaryPath), { recursive: true });
      await copyResolvedFile(railpackMiseLocalBinaryPath, binaryPath);
    }
    appendLog(`Seeded Mise from local binary ${railpackMiseLocalBinaryPath}.\n`);
    return true;
  }

  return false;
}

async function findFileRecursive(rootDir: string, targetFileName: string): Promise<string | null> {
  const entries = await readdir(rootDir, { withFileTypes: true });

  for (const entry of entries) {
    const fullPath = path.join(rootDir, entry.name);

    if (entry.isFile() && entry.name.toLowerCase() === targetFileName.toLowerCase()) {
      return fullPath;
    }

    if (entry.isDirectory()) {
      const nested = await findFileRecursive(fullPath, targetFileName);
      if (nested) {
        return nested;
      }
    }
  }

  return null;
}

async function ensureRailpackMiseInstalled(appendLog: (text: string) => void): Promise<void> {
  if (process.platform !== "win32" || !railpackMisePrefetchEnabled) {
    return;
  }

  if (ensureMiseInstallPromise) {
    await ensureMiseInstallPromise;
    return;
  }

  ensureMiseInstallPromise = (async () => {
    const cacheDirs = getRailpackMiseCacheDirs();
    const binaryNames = getMiseBinaryFileNames(railpackMiseVersion);
    const binaryPaths = cacheDirs.flatMap((cacheDir) =>
      binaryNames.map((binaryName) => path.join(cacheDir, binaryName))
    );

    const validBinaryPaths: string[] = [];
    for (const binaryPath of binaryPaths) {
      if (!fs.existsSync(binaryPath)) {
        continue;
      }

      if (isMiseBinaryVersionMatch(binaryPath, railpackMiseVersion)) {
        validBinaryPaths.push(binaryPath);
        continue;
      }

      appendLog(
        `Ignoring cached Mise binary with mismatched version at ${binaryPath}; expected ${railpackMiseVersion}.\n`
      );
      await removeWithRetry(binaryPath, false);
    }

    const requiredBinaryPaths = cacheDirs.flatMap((cacheDir) =>
      binaryNames.map((binaryName) => path.join(cacheDir, binaryName))
    );

    if (requiredBinaryPaths.every((binaryPath) => fs.existsSync(binaryPath))) {
      appendLog(`Mise runtime already cached at ${requiredBinaryPaths.join(", ")}\n`);
      return;
    }

    for (const cacheDir of cacheDirs) {
      await mkdir(cacheDir, { recursive: true });
    }

    const existingBinary = validBinaryPaths[0];
    if (existingBinary) {
      for (const binaryPath of requiredBinaryPaths) {
        if (!fs.existsSync(binaryPath)) {
          await copyResolvedFile(existingBinary, binaryPath);
        }
      }
      appendLog(`Reused cached Mise binary for ${requiredBinaryPaths.join(", ")}\n`);
      return;
    }

    if (await trySeedMiseFromLocalSources(requiredBinaryPaths, appendLog)) {
      appendLog(`Verified local Mise seed for ${requiredBinaryPaths.join(", ")}\n`);
      return;
    }

    const assetName = getMiseAssetName(railpackMiseVersion);
    const downloadUrl =
      railpackMiseDownloadUrl ||
      `https://github.com/jdx/mise/releases/download/v${railpackMiseVersion}/${assetName}`;

    appendLog(`Preloading Railpack Mise runtime ${railpackMiseVersion}...\n`);

    for (let attempt = 1; attempt <= railpackMisePrefetchRetries; attempt += 1) {
      const cacheDir = cacheDirs[0];
      const zipPath = path.join(cacheDir, `${assetName}.download-${Date.now()}-${attempt}.zip`);
      const extractDir = path.join(cacheDir, `extract-${Date.now()}-${attempt}`);

      try {
        appendLog(`Mise preload download attempt ${attempt}/${railpackMisePrefetchRetries}...\n`);

        await downloadMiseArchive(downloadUrl, zipPath, appendLog);

        const archive = new AdmZip(zipPath);
        archive.extractAllTo(extractDir, true);

        const foundMise = await findFileRecursive(extractDir, "mise.exe");
        if (!foundMise) {
          throw new Error(`Could not find mise.exe in ${assetName}`);
        }

        for (const binaryPath of requiredBinaryPaths) {
          await copyResolvedFile(foundMise, binaryPath);
        }
        appendLog(`Preloaded Mise to ${requiredBinaryPaths.join(", ")}.\n`);
        await removeWithRetry(zipPath, false);
        await removeWithRetry(extractDir, true);
        return;
      } catch (error) {
        try {
          await removeWithRetry(zipPath, false);
        } catch {
          // Do not fail deployment on best-effort cleanup.
        }

        try {
          await removeWithRetry(extractDir, true);
        } catch {
          // Do not fail deployment on best-effort cleanup.
        }

        const message = error instanceof Error ? error.message : String(error);
        if (attempt < railpackMisePrefetchRetries) {
          appendLog(
            `Mise preload attempt ${attempt}/${railpackMisePrefetchRetries} failed (${message}). Retrying in ${Math.round(railpackMisePrefetchRetryDelayMs / 1000)}s...\n`
          );
          await sleep(railpackMisePrefetchRetryDelayMs);
          continue;
        }

        throw new Error(
          `Failed to preload Railpack Mise runtime from ${downloadUrl}: ${message}`
        );
      }
    }
  })();

  try {
    await ensureMiseInstallPromise;
  } finally {
    ensureMiseInstallPromise = null;
  }
}

function getContainerName(deploymentId: string): string {
  return `brimble-app-${deploymentId}`;
}

function getDefaultAppRoute(deploymentId: string): string {
  return `${appRoutePrefix}/${deploymentId}`;
}

function getDefaultAppHost(deploymentId: string): string {
  return `${deploymentId}${deploymentHostSuffix}`;
}

function getHostLiveUrl(deploymentId: string): string | null {
  try {
    const parsedBase = new URL(publicBaseUrl);
    const portPart = parsedBase.port ? `:${parsedBase.port}` : "";
    return `${parsedBase.protocol}//${getDefaultAppHost(deploymentId)}${portPart}`;
  } catch {
    return null;
  }
}

function getDefaultLiveUrl(deploymentId: string): string {
  if (deploymentPreferredIngress === "host") {
    const hostUrl = getHostLiveUrl(deploymentId);
    if (hostUrl) {
      return hostUrl;
    }
  }

  return `${publicBaseUrl}${getDefaultAppRoute(deploymentId)}`;
}

export function getDeploymentLiveUrl(deploymentId: string): string {
  return deploymentLiveUrls.get(deploymentId) || getDefaultLiveUrl(deploymentId);
}

function renderCaddyfile(): string {
  const lines: string[] = [
    ":80 {",
    "    handle /api/* {",
    "        reverse_proxy backend:4000",
    "    }",
    "",
  ];

  const entries = Array.from(deploymentUpstreams.entries()).sort((a, b) =>
    a[0].localeCompare(b[0])
  );

  entries.forEach(([deploymentId, upstream], index) => {
    const hostMatcherName = `deployment_host_${index}`;
    lines.push(`    @${hostMatcherName} host ${getDefaultAppHost(deploymentId)}`);
    lines.push(`    handle @${hostMatcherName} {`);
    lines.push(`        reverse_proxy ${upstream}`);
    lines.push("    }");
    lines.push("");

    const route = `${appRoutePrefix}/${deploymentId}*`;
    lines.push(`    handle_path ${route} {`);
    lines.push(`        reverse_proxy ${upstream}`);
    lines.push("    }");
    lines.push("");
  });

  lines.push("    handle {");
  lines.push("        reverse_proxy frontend:5173");
  lines.push("    }");
  lines.push("}");

  return lines.join("\n");
}

async function syncCaddyConfig(): Promise<void> {
  const caddyfileBody = renderCaddyfile();
  const endpoints = [caddyAdminUrl];

  if (caddyAdminFallbackUrl && caddyAdminFallbackUrl !== caddyAdminUrl) {
    endpoints.push(caddyAdminFallbackUrl);
  }

  let lastError: Error | null = null;

  for (const endpoint of endpoints) {
    try {
      const targetUrl = new URL(`${endpoint}/load?adapter=caddyfile`);
      const payload = Buffer.from(caddyfileBody, "utf8");
      const client = targetUrl.protocol === "https:" ? https : http;

      const response = await new Promise<{ statusCode: number; bodyText: string }>((resolve, reject) => {
        const request = client.request(
          targetUrl,
          {
            method: "POST",
            headers: {
              "Content-Type": "text/caddyfile",
              "Content-Length": String(payload.length),
            },
          },
          (res) => {
            let responseBody = "";
            res.setEncoding("utf8");
            res.on("data", (chunk) => {
              responseBody += chunk;
            });
            res.on("end", () => {
              resolve({
                statusCode: res.statusCode || 0,
                bodyText: responseBody,
              });
            });
          }
        );

        request.on("error", reject);
        request.write(payload);
        request.end();
      });

      if (response.statusCode < 200 || response.statusCode >= 300) {
        throw new Error(`Caddy reload failed at ${endpoint}: ${response.statusCode} ${response.bodyText}`);
      }

      return;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      lastError = new Error(`Caddy admin endpoint ${endpoint} failed: ${message}`);
    }
  }

  throw lastError || new Error("Caddy reload failed at all configured admin endpoints.");
}

async function resolveContainerUpstream(containerName: string, internalPort: number): Promise<string> {
  const inspectResult = await runCommand(
    "docker",
    ["inspect", containerName, "--format", "{{json .NetworkSettings.Networks}}"],
    "system",
    false
  );

  if (inspectResult.code !== 0) {
    throw new Error(inspectResult.stderr || "Docker inspect failed");
  }

  const parsedNetworks = JSON.parse(inspectResult.stdout.trim()) as Record<
    string,
    { IPAddress?: string }
  >;
  const networkIp = parsedNetworks[deploymentDockerNetwork]?.IPAddress;

  if (!networkIp) {
    throw new Error(`Could not resolve container IP on ${deploymentDockerNetwork}.`);
  }

  return `${networkIp}:${internalPort}`;
}

async function resolveImagePort(imageTag: string): Promise<number> {
  const inspectResult = await runCommand(
    "docker",
    ["image", "inspect", imageTag, "--format", "{{json .Config.ExposedPorts}}"],
    "system",
    false
  );

  if (inspectResult.code !== 0) {
    return 3000;
  }

  const text = inspectResult.stdout.trim();
  if (!text || text === "null") {
    return 3000;
  }

  const exposed = JSON.parse(text) as Record<string, unknown>;
  const parsedPorts = Object.keys(exposed)
    .map((key) => Number(key.split("/")[0]))
    .filter((port) => Number.isFinite(port) && port > 0);

  if (parsedPorts.length === 0) {
    return 3000;
  }

  const preferredPorts = [80, 3000, 5173, 8080, 4000];
  for (const preferred of preferredPorts) {
    if (parsedPorts.includes(preferred)) {
      return preferred;
    }
  }

  const nonAdminPorts = parsedPorts.filter((port) => port !== 2019);
  if (nonAdminPorts.length > 0) {
    return nonAdminPorts[0];
  }

  return parsedPorts[0];
}

async function ensureDeploymentNetwork(deploymentId: string): Promise<void> {
  const inspectResult = await runCommand(
    "docker",
    ["network", "inspect", deploymentDockerNetwork],
    deploymentId,
    false
  );

  if (inspectResult.code === 0) {
    return;
  }

  const createResult = await runCommand(
    "docker",
    ["network", "create", deploymentDockerNetwork],
    deploymentId,
    false
  );

  if (createResult.code !== 0) {
    throw new Error(createResult.stderr || `Failed to create Docker network ${deploymentDockerNetwork}`);
  }
}

function runCommand(
  command: string,
  args: string[],
  deploymentId: string,
  streamLogs: boolean,
  onChunk?: (text: string) => void,
  options?: RunCommandOptions
): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    if (canceledDeployments.has(deploymentId)) {
      reject(new DeploymentCanceledError());
      return;
    }

    const child = spawn(command, args, {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        ...(options?.env || {}),
      },
      cwd: options?.cwd,
    });
    let stdout = "";
    let stderr = "";
    const startedAt = Date.now();
    let finished = false;

    const timeoutHandle =
      options?.timeoutMs && options.timeoutMs > 0
        ? setTimeout(() => {
            if (finished) {
              return;
            }

            child.kill("SIGTERM");
            const timeoutError = new Error(
              `Command '${command}' timed out after ${Math.round(options.timeoutMs! / 1000)}s.`
            );
            reject(timeoutError);
          }, options.timeoutMs)
        : null;

    const heartbeatHandle =
      options?.heartbeatMs && options.heartbeatMs > 0
        ? setInterval(() => {
            if (finished) {
              return;
            }

            const elapsedMs = Date.now() - startedAt;
            const message = options.heartbeatMessage
              ? options.heartbeatMessage(elapsedMs)
              : `Command '${command}' is still running after ${Math.round(elapsedMs / 1000)}s...`;
            if (streamLogs) {
              emitLog(deploymentId, `${message}\n`);
            }
            onChunk?.(`${message}\n`);
          }, options.heartbeatMs)
        : null;

    const cleanup = () => {
      finished = true;
      if (activeCommands.get(deploymentId) === child) {
        activeCommands.delete(deploymentId);
      }
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
      }
      if (heartbeatHandle) {
        clearInterval(heartbeatHandle);
      }
    };

    activeCommands.set(deploymentId, child);

    child.stdout?.on("data", (chunk: Buffer) => {
      const text = chunk.toString();
      stdout += text;
      if (streamLogs) {
        emitLog(deploymentId, text);
      }
      onChunk?.(text);
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString();
      stderr += text;
      if (streamLogs) {
        emitLog(deploymentId, text);
      }
      onChunk?.(text);
    });

    child.on("error", (error) => {
      cleanup();
      const detail =
        (error as NodeJS.ErrnoException).code === "ENOENT"
          ? `Command '${command}' was not found in PATH.`
          : `Failed to start command '${command}'.`;
      emitLog(deploymentId, `${detail}\n`);
      reject(error);
    });

    child.on("close", (code) => {
      cleanup();

      if (canceledDeployments.has(deploymentId)) {
        reject(new DeploymentCanceledError());
        return;
      }

      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

export async function cancelDeployment(deploymentId: string): Promise<boolean> {
  const deployment = await prisma.deployment.findUnique({
    where: { id: deploymentId },
  });

  if (!deployment) {
    return false;
  }

  if (
    deployment.status === DeploymentStatus.RUNNING ||
    deployment.status === DeploymentStatus.FAILED
  ) {
    return false;
  }

  canceledDeployments.add(deploymentId);

  const activeChild = activeCommands.get(deploymentId);
  if (activeChild) {
    activeChild.kill("SIGTERM");
    setTimeout(() => {
      if (!activeChild.killed) {
        activeChild.kill("SIGKILL");
      }
    }, 3000);
  }

  emitLog(deploymentId, "[system] cancel requested by user\n");

  return true;
}

export async function stopDeployment(deploymentId: string): Promise<boolean> {
  const deployment = await prisma.deployment.findUnique({
    where: { id: deploymentId },
  });

  if (!deployment) {
    return false;
  }

  if (deployment.status !== DeploymentStatus.RUNNING) {
    return false;
  }

  const containerName = getContainerName(deploymentId);
  const removeResult = await runCommand(
    "docker",
    ["rm", "-f", containerName],
    deploymentId,
    false
  );

  if (removeResult.code !== 0) {
    const fallbackContainerId = deployment.containerId;
    if (!fallbackContainerId) {
      throw new Error(removeResult.stderr || `Failed to stop container ${containerName}`);
    }

    const fallbackRemove = await runCommand(
      "docker",
      ["rm", "-f", fallbackContainerId],
      deploymentId,
      false
    );

    if (fallbackRemove.code !== 0) {
      throw new Error(fallbackRemove.stderr || `Failed to stop container ${containerName}`);
    }
  }

  if (deploymentUpstreams.delete(deploymentId)) {
    try {
      await syncCaddyConfig();
    } catch {
      // Ignore caddy sync errors while stopping deployment.
    }
  }

  deploymentLiveUrls.delete(deploymentId);

  const stopMessage = "[system] deployment stopped by user\n";
  emitLog(deploymentId, stopMessage);

  await prisma.deployment.update({
    where: { id: deploymentId },
    data: {
      status: DeploymentStatus.FAILED,
      containerId: null,
      logs: `${deployment.logs || ""}${stopMessage}`,
    },
  });

  return true;
}

export async function restartDeployment(deploymentId: string): Promise<boolean> {
  const deployment = await prisma.deployment.findUnique({
    where: { id: deploymentId },
  });

  if (!deployment) {
    return false;
  }

  const wasStoppedByUser =
    deployment.status === DeploymentStatus.FAILED &&
    (deployment.logs || "").includes("[system] deployment stopped by user");

  if (!wasStoppedByUser) {
    return false;
  }

  const internalPort = await resolveImagePort(deployment.imageTag);
  await ensureDeploymentNetwork(deploymentId);

  const containerName = getContainerName(deploymentId);
  const runArgs = [
    "run",
    "-d",
    "--name",
    containerName,
    "--network",
    deploymentDockerNetwork,
    deployment.imageTag,
  ];

  let runResult = await runCommand("docker", runArgs, deploymentId, false);
  if (runResult.code !== 0 && (runResult.stderr || "").toLowerCase().includes("already in use")) {
    await runCommand("docker", ["rm", "-f", containerName], deploymentId, false);
    runResult = await runCommand("docker", runArgs, deploymentId, false);
  }

  if (runResult.code !== 0) {
    throw new Error(runResult.stderr || "Docker run failed while restarting deployment");
  }

  const idParts = runResult.stdout.trim().split(/\s+/).filter(Boolean);
  const containerId = idParts.length > 0 ? idParts[idParts.length - 1] : null;
  const defaultRoute = getDefaultAppRoute(deploymentId);

  try {
    const upstream = await resolveContainerUpstream(containerName, internalPort);
    deploymentUpstreams.set(deploymentId, upstream);
    await syncCaddyConfig();
    deploymentLiveUrls.set(deploymentId, getDefaultLiveUrl(deploymentId));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await runCommand("docker", ["rm", "-f", containerName], deploymentId, false);
    deploymentUpstreams.delete(deploymentId);
    throw new Error(`Caddy sync failed during restart (${message}). Deployment requires Caddy ingress.`);
  }

  const restartMessage = "[system] deployment restarted by user\n";
  emitLog(deploymentId, restartMessage);

  await prisma.deployment.update({
    where: { id: deploymentId },
    data: {
      status: DeploymentStatus.RUNNING,
      containerId,
      logs: `${deployment.logs || ""}${restartMessage}`,
    },
  });

  return true;
}

function resolveRailpackCommand(): string {
  const fromEnv = process.env.RAILPACK_BIN;
  if (fromEnv && fs.existsSync(fromEnv)) {
    return fromEnv;
  }

  const windowsRailpack = process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, "Railpack", "railpack.exe")
    : null;

  if (windowsRailpack && fs.existsSync(windowsRailpack)) {
    return windowsRailpack;
  }

  const candidates = [
    "railpack",
    "/root/.local/bin/railpack",
    "/root/.railpack/bin/railpack",
    "/usr/local/bin/railpack",
  ];

  for (const candidate of candidates) {
    if (candidate === "railpack") {
      return candidate;
    }

    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  return "railpack";
}

async function cloneRepositoryWithRetry(
  gitUrl: string,
  targetDir: string,
  deploymentId: string,
  appendLog: (text: string) => void,
  maxAttempts = 3
): Promise<void> {
  const caBundlePath = process.env.GIT_SSL_CAINFO || "/etc/ssl/certs/ca-certificates.crt";

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    appendLog(`Cloning repository (attempt ${attempt}/${maxAttempts})...\n`);

    const cloneResult = await runCommand(
      "git",
      ["-c", `http.sslCAInfo=${caBundlePath}`, "clone", "--depth", "1", gitUrl, targetDir],
      deploymentId,
      false,
      appendLog
    );

    if (cloneResult.code === 0) {
      appendLog("Repository cloned successfully.\n");
      return;
    }

    const reason = (cloneResult.stderr || cloneResult.stdout || "Git clone failed")
      .trim()
      .replace(/\s+/g, " ");

    const hasCertVerificationFailure = reason.toLowerCase().includes("server certificate verification failed");
    if (hasCertVerificationFailure) {
      appendLog("Clone failed due to TLS certificate verification. Retrying clone with sslVerify=false fallback for this deployment attempt...\n");

      const insecureCloneResult = await runCommand(
        "git",
        ["-c", "http.sslVerify=false", "clone", "--depth", "1", gitUrl, targetDir],
        deploymentId,
        false,
        appendLog
      );

      if (insecureCloneResult.code === 0) {
        appendLog("Repository cloned successfully using temporary TLS verification bypass.\n");
        return;
      }
    }

    if (attempt < maxAttempts) {
      appendLog(`Clone attempt ${attempt} failed: ${reason}\nRetrying in 5 seconds...\n`);
      await sleep(5000);
      continue;
    }

    throw new Error(
      `Git clone failed after ${maxAttempts} attempts. Check internet/proxy access to ${gitUrl}. Last error: ${reason}`
    );
  }
}

async function buildStaticSiteImageFallback(
  sourceDir: string,
  imageTag: string,
  deploymentId: string,
  appendLog: (text: string) => void
): Promise<void> {
  appendLog("Attempting static-site fallback build (local npm/pnpm/yarn + Caddy image)...\n");

  const packageJsonPath = path.join(sourceDir, "package.json");
  if (!fs.existsSync(packageJsonPath)) {
    throw new Error("Static fallback requires package.json at repository root.");
  }

  const hasPnpmLock = fs.existsSync(path.join(sourceDir, "pnpm-lock.yaml"));
  const hasYarnLock = fs.existsSync(path.join(sourceDir, "yarn.lock"));
  const hasNpmLock = fs.existsSync(path.join(sourceDir, "package-lock.json"));

  if (hasPnpmLock) {
    appendLog("Static fallback using pnpm.\n");
    const installResult = await runCommand(
      "sh",
      ["-lc", "corepack enable && pnpm install --frozen-lockfile"],
      deploymentId,
      false,
      appendLog,
      { cwd: sourceDir, timeoutMs: buildTimeoutMs }
    );

    if (installResult.code !== 0) {
      throw new Error(installResult.stderr || installResult.stdout || "pnpm install failed");
    }

    const buildResult = await runCommand(
      "sh",
      ["-lc", "pnpm build"],
      deploymentId,
      false,
      appendLog,
      { cwd: sourceDir, timeoutMs: buildTimeoutMs }
    );

    if (buildResult.code !== 0) {
      throw new Error(buildResult.stderr || buildResult.stdout || "pnpm build failed");
    }
  } else if (hasYarnLock) {
    appendLog("Static fallback using yarn.\n");
    const installResult = await runCommand(
      "sh",
      ["-lc", "corepack enable && yarn install --frozen-lockfile"],
      deploymentId,
      false,
      appendLog,
      { cwd: sourceDir, timeoutMs: buildTimeoutMs }
    );

    if (installResult.code !== 0) {
      throw new Error(installResult.stderr || installResult.stdout || "yarn install failed");
    }

    const buildResult = await runCommand(
      "sh",
      ["-lc", "yarn build"],
      deploymentId,
      false,
      appendLog,
      { cwd: sourceDir, timeoutMs: buildTimeoutMs }
    );

    if (buildResult.code !== 0) {
      throw new Error(buildResult.stderr || buildResult.stdout || "yarn build failed");
    }
  } else {
    appendLog(`Static fallback using ${hasNpmLock ? "npm ci" : "npm install"}.\n`);
    const installArgs = hasNpmLock ? ["ci"] : ["install"];
    const installResult = await runCommand(
      "npm",
      installArgs,
      deploymentId,
      false,
      appendLog,
      { cwd: sourceDir, timeoutMs: buildTimeoutMs }
    );

    if (installResult.code !== 0) {
      throw new Error(installResult.stderr || installResult.stdout || "npm install failed");
    }

    const buildResult = await runCommand(
      "npm",
      ["run", "build"],
      deploymentId,
      false,
      appendLog,
      { cwd: sourceDir, timeoutMs: buildTimeoutMs }
    );

    if (buildResult.code !== 0) {
      throw new Error(buildResult.stderr || buildResult.stdout || "npm run build failed");
    }
  }

  const staticOutputDir = process.env.STATIC_BUILD_OUTPUT_DIR || "dist";
  const builtSiteDir = path.join(sourceDir, staticOutputDir);
  if (!fs.existsSync(builtSiteDir)) {
    throw new Error(`Static fallback build completed but output directory '${staticOutputDir}' was not found.`);
  }

  const imageContextDir = await mkdtemp(path.join(tmpdir(), "brimble-static-image-"));

  try {
    await cp(builtSiteDir, path.join(imageContextDir, "site"), { recursive: true });
    await rewriteStaticHtmlAssetPaths(path.join(imageContextDir, "site"), appendLog);

    await writeFile(
      path.join(imageContextDir, "Caddyfile"),
      [":80 {", "    root * /srv", "    try_files {path} /index.html", "    file_server", "}", ""].join("\n"),
      "utf8"
    );

    await writeFile(
      path.join(imageContextDir, "Dockerfile"),
      [
        "FROM caddy:2.11.2-alpine",
        "COPY Caddyfile /etc/caddy/Caddyfile",
        "COPY site /srv",
        "EXPOSE 80",
        "",
      ].join("\n"),
      "utf8"
    );

    const dockerBuildResult = await runCommand(
      "docker",
      ["build", "-t", imageTag, imageContextDir],
      deploymentId,
      false,
      appendLog,
      {
        timeoutMs: buildTimeoutMs,
        heartbeatMs: buildHeartbeatMs,
        heartbeatMessage: (elapsedMs) =>
          `Static fallback Docker image build still running (${Math.round(elapsedMs / 1000)}s elapsed)...`,
      }
    );

    if (dockerBuildResult.code !== 0) {
      throw new Error(dockerBuildResult.stderr || dockerBuildResult.stdout || "Static fallback Docker build failed");
    }

    appendLog(`Static-site fallback built image ${imageTag} from ${builtSiteDir}.\n`);
  } finally {
    await rm(imageContextDir, { recursive: true, force: true });
  }
}

async function buildImage(
  sourceDir: string,
  imageTag: string,
  deploymentId: string,
  railpackCommand: string,
  appendLog: (text: string) => void
): Promise<void> {
  await ensureRailpackMiseInstalled(appendLog);
  let buildkitHost: string | null = null;

  try {
    buildkitHost = await ensureBuildkitForRailpack(deploymentId, appendLog);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    appendLog(`BuildKit bootstrap failed (${message}). Falling back to static-site Docker build.\n`);
    await buildStaticSiteImageFallback(sourceDir, imageTag, deploymentId, appendLog);
    return;
  }

  appendLog(`Building image ${imageTag} with Railpack...\n`);
  let lastRailpackError = "Railpack build failed";

  for (let attempt = 1; attempt <= railpackBuildRetries; attempt += 1) {
    try {
      const buildResult = await runCommand(
        railpackCommand,
        ["build", "--name", imageTag, sourceDir],
        deploymentId,
        false,
        appendLog,
        {
          timeoutMs: buildTimeoutMs,
          heartbeatMs: buildHeartbeatMs,
          heartbeatMessage: (elapsedMs) =>
            `Build still running (${Math.round(elapsedMs / 1000)}s elapsed)...`,
          env: buildkitHost ? { BUILDKIT_HOST: buildkitHost } : undefined,
        }
      );

      if (buildResult.code === 0) {
        return;
      }

      const railpackError = (buildResult.stderr || buildResult.stdout || "Railpack build failed").trim();
      lastRailpackError = railpackError || lastRailpackError;

      if (isRailpackImageFetchError(railpackError) || isBuildkitRelatedError(railpackError)) {
        appendLog("Railpack registry/buildkit path failed. Falling back to static-site Docker build.\n");
        await buildStaticSiteImageFallback(sourceDir, imageTag, deploymentId, appendLog);
        return;
      }

      if (
        attempt < railpackBuildRetries &&
        isTransientRailpackBootstrapError(railpackError)
      ) {
        appendLog(
          `Railpack build attempt ${attempt}/${railpackBuildRetries} failed due to transient network/bootstrap error. Retrying in ${Math.round(railpackBuildRetryDelayMs / 1000)}s...\n`
        );
        await sleep(railpackBuildRetryDelayMs);
        continue;
      }

      throw new Error(railpackError || "Railpack build failed");
    } catch (error) {
      if (isErrnoException(error) && error.code === "ENOENT") {
        appendLog("Railpack is not installed or not found in PATH. Falling back to static-site Docker build.\n");
        await buildStaticSiteImageFallback(sourceDir, imageTag, deploymentId, appendLog);
        return;
      }

      if (error instanceof Error) {
        lastRailpackError = error.message || lastRailpackError;

        if (isRailpackImageFetchError(error.message) || isBuildkitRelatedError(error.message)) {
          appendLog("Railpack registry/buildkit path failed. Falling back to static-site Docker build.\n");
          await buildStaticSiteImageFallback(sourceDir, imageTag, deploymentId, appendLog);
          return;
        }

        if (
          attempt < railpackBuildRetries &&
          isTransientRailpackBootstrapError(error.message)
        ) {
          appendLog(
            `Railpack build attempt ${attempt}/${railpackBuildRetries} failed due to transient network/bootstrap error. Retrying in ${Math.round(railpackBuildRetryDelayMs / 1000)}s...\n`
          );
          await sleep(railpackBuildRetryDelayMs);
          continue;
        }
      }

      throw error;
    }
  }

  throw new Error(`Railpack build failed after retry attempts. Last error: ${lastRailpackError}`);
}

async function ensureBuildkitForRailpack(
  deploymentId: string,
  appendLog: (text: string) => void
): Promise<string | null> {
  const configuredHost = process.env.BUILDKIT_HOST;
  if (configuredHost) {
    return configuredHost;
  }

  const buildkitHost = "docker-container://buildkit";
  const inspectResult = await runCommand(
    "docker",
    ["inspect", "--format", "{{.State.Running}}", "buildkit"],
    deploymentId,
    false,
    appendLog
  );

  if (inspectResult.code !== 0) {
    for (let attempt = 1; attempt <= buildkitBootstrapRetries; attempt += 1) {
      appendLog(`Starting local BuildKit daemon for Railpack (attempt ${attempt}/${buildkitBootstrapRetries})...\n`);
      await runCommand("docker", ["rm", "-f", "buildkit"], deploymentId, false);

      const runResult = await runCommand(
        "docker",
        [
          "run",
          "-d",
          "--privileged",
          "--name",
          "buildkit",
          "--restart",
          "unless-stopped",
          "moby/buildkit",
        ],
        deploymentId,
        false,
        appendLog
      );

      if (runResult.code === 0) {
        appendLog(`BuildKit daemon ready. Using ${buildkitHost}.\n`);
        return buildkitHost;
      }

      const reason = (runResult.stderr || runResult.stdout || "Failed to start BuildKit daemon")
        .trim()
        .replace(/\s+/g, " ");

      if (attempt < buildkitBootstrapRetries) {
        appendLog(
          `BuildKit bootstrap attempt ${attempt}/${buildkitBootstrapRetries} failed (${reason}). Retrying in ${Math.round(buildkitBootstrapRetryDelayMs / 1000)}s...\n`
        );
        await sleep(buildkitBootstrapRetryDelayMs);
        continue;
      }

      throw new Error(reason || "Failed to start BuildKit daemon");
    }
  }

  if (inspectResult.stdout.trim() !== "true") {
    appendLog("Starting existing BuildKit container for Railpack...\n");
    const startResult = await runCommand(
      "docker",
      ["start", "buildkit"],
      deploymentId,
      false,
      appendLog
    );

    if (startResult.code !== 0) {
      throw new Error(startResult.stderr || "Failed to start existing BuildKit container");
    }
  }

  appendLog(`Using local BuildKit host ${buildkitHost}.\n`);
  return buildkitHost;
}

async function removeDeploymentContainerBestEffort(deploymentId: string, containerId: string | null): Promise<void> {
  const containerName = getContainerName(deploymentId);

  const removeByName = await runCommand("docker", ["rm", "-f", containerName], deploymentId, false);
  if (removeByName.code === 0) {
    return;
  }

  if (!containerId) {
    return;
  }

  await runCommand("docker", ["rm", "-f", containerId], deploymentId, false);
}

async function runDeploymentAutoCleanup(triggerDeploymentId: string): Promise<void> {
  if (!deploymentAutoCleanupEnabled) {
    return;
  }

  const deployments = await prisma.deployment.findMany({
    orderBy: { createdAt: "desc" },
  });

  const staleDeployments = deployments.slice(deploymentAutoCleanupKeepCount);
  if (staleDeployments.length === 0) {
    return;
  }

  let caddyConfigNeedsSync = false;

  for (const staleDeployment of staleDeployments) {
    await removeDeploymentContainerBestEffort(staleDeployment.id, staleDeployment.containerId);

    if (deploymentUpstreams.delete(staleDeployment.id)) {
      caddyConfigNeedsSync = true;
    }
    deploymentLiveUrls.delete(staleDeployment.id);

    await runCommand("docker", ["image", "rm", "-f", staleDeployment.imageTag], triggerDeploymentId, false);

    if (staleDeployment.gitUrl.startsWith("upload://")) {
      const uploadPath = staleDeployment.gitUrl.replace("upload://", "");
      await rm(uploadPath, { recursive: true, force: true });
    }

    await prisma.deployment.delete({ where: { id: staleDeployment.id } });
  }

  if (caddyConfigNeedsSync) {
    try {
      await syncCaddyConfig();
    } catch {
      // Ignore Caddy sync errors during background cleanup.
    }
  }
}

export async function executePipeline(deploymentId: string): Promise<void> {
  canceledDeployments.delete(deploymentId);

  const deployment = await prisma.deployment.findUnique({
    where: { id: deploymentId },
  });

  if (!deployment) {
    throw new Error(`Deployment ${deploymentId} not found`);
  }

  const tempDir = await mkdtemp(path.join(tmpdir(), `brimble-${deploymentId}-`));
  const uploadedSource = deployment.gitUrl.startsWith("upload://")
    ? deployment.gitUrl.replace("upload://", "")
    : null;
  const railpackCommand = resolveRailpackCommand();
  const defaultRoute = getDefaultAppRoute(deploymentId);
  let bufferedLogs = deployment.logs || "";
  let logWrite = Promise.resolve();

  const appendLog = (text: string): void => {
    emitLog(deploymentId, text);
    bufferedLogs += text;

    logWrite = logWrite.then(async () => {
      await prisma.deployment.update({
        where: { id: deploymentId },
        data: { logs: bufferedLogs },
      });
    });
  };

  try {
    await prisma.deployment.update({
      where: { id: deploymentId },
      data: { status: DeploymentStatus.BUILDING },
    });

    if (uploadedSource) {
      await cp(uploadedSource, tempDir, { recursive: true });
    } else {
      await cloneRepositoryWithRetry(deployment.gitUrl, tempDir, deploymentId, appendLog);
    }

    await buildImage(tempDir, deployment.imageTag, deploymentId, railpackCommand, appendLog);

    await logWrite;

    await prisma.deployment.update({
      where: { id: deploymentId },
      data: { status: DeploymentStatus.DEPLOYING },
    });

    const internalPort = await resolveImagePort(deployment.imageTag);
    await ensureDeploymentNetwork(deploymentId);

    const runResult = await runCommand(
      "docker",
      [
        "run",
        "-d",
        "--name",
        getContainerName(deploymentId),
        "--network",
        deploymentDockerNetwork,
        deployment.imageTag,
      ],
      deploymentId,
      false
    );

    if (runResult.code !== 0) {
      throw new Error(runResult.stderr || "Docker run failed");
    }

    const idParts = runResult.stdout.trim().split(/\s+/).filter(Boolean);
    const containerId = idParts.length > 0 ? idParts[idParts.length - 1] : null;
    const upstream = await resolveContainerUpstream(getContainerName(deploymentId), internalPort);

    deploymentUpstreams.set(deploymentId, upstream);
    await syncCaddyConfig();
    deploymentLiveUrls.set(deploymentId, getDefaultLiveUrl(deploymentId));

    await prisma.deployment.update({
      where: { id: deploymentId },
      data: {
        status: DeploymentStatus.RUNNING,
        containerId,
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Deployment failed";
    appendLog(`${message}\n`);
    await logWrite;

    if (deploymentUpstreams.delete(deploymentId)) {
      try {
        await syncCaddyConfig();
      } catch {
        // Ignore Caddy rollback errors during failure handling.
      }
    }

    await runCommand(
      "docker",
      ["rm", "-f", getContainerName(deploymentId)],
      deploymentId,
      false
    );

    deploymentLiveUrls.delete(deploymentId);

    await prisma.deployment.update({
      where: { id: deploymentId },
      data: { status: DeploymentStatus.FAILED },
    });

    throw error;
  } finally {
    if (canceledDeployments.has(deploymentId)) {
      deploymentLiveUrls.delete(deploymentId);
    }
    canceledDeployments.delete(deploymentId);
    activeCommands.delete(deploymentId);
    await rm(tempDir, { recursive: true, force: true });
    if (uploadedSource) {
      await rm(uploadedSource, { recursive: true, force: true });
    }

    try {
      await runDeploymentAutoCleanup(deploymentId);
    } catch (cleanupError) {
      const message = cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
      console.error(`Deployment auto-cleanup failed after ${deploymentId}: ${message}`);
    }
  }
}
