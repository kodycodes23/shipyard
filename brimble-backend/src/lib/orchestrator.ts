import { EventEmitter } from "events";
import { mkdir, rm } from "fs/promises";
import path from "path";
import { spawn } from "child_process";
import simpleGit from "simple-git";
import { DeploymentStatus, PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();
const deploymentDockerNetwork = process.env.DEPLOYMENT_DOCKER_NETWORK || "brimble-net";

export const logEmitter = new EventEmitter();

type CommandResult = {
  code: number;
  stdout: string;
  stderr: string;
};

function runCommand(command: string, args: string[]): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });

    child.on("error", (error) => {
      reject(error);
    });

    child.on("close", (code) => {
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

export async function startDeployment(deploymentId: string): Promise<void> {
  const deployment = await prisma.deployment.findUnique({
    where: { id: deploymentId },
  });

  if (!deployment) {
    throw new Error(`Deployment ${deploymentId} not found`);
  }

  const deploymentDir = path.posix.join("/tmp/brimble", deploymentId);
  const parentDir = path.posix.dirname(deploymentDir);

  await mkdir(parentDir, { recursive: true });
  await rm(deploymentDir, { recursive: true, force: true });

  try {
    await prisma.deployment.update({
      where: { id: deploymentId },
      data: { status: DeploymentStatus.BUILDING },
    });

    const git = simpleGit();
    await git.clone(deployment.gitUrl, deploymentDir);

    const build = spawn("railpack", ["build", "--name", deployment.imageTag, deploymentDir], {
      stdio: ["ignore", "pipe", "pipe"],
    });

    let combinedLogs = deployment.logs || "";
    let logWrite = Promise.resolve();

    const appendLogChunk = (chunk: Buffer): void => {
      const text = chunk.toString();
      logEmitter.emit("log", { id: deploymentId, text });

      combinedLogs += text;
      logWrite = logWrite.then(async () => {
        await prisma.deployment.update({
          where: { id: deploymentId },
          data: { logs: combinedLogs },
        });
      });
    };

    build.stdout?.on("data", appendLogChunk);
    build.stderr?.on("data", appendLogChunk);

    const exitCode = await new Promise<number>((resolve, reject) => {
      build.on("error", (error) => {
        reject(error);
      });

      build.on("close", (code) => {
        resolve(code ?? 1);
      });
    });

    await logWrite;

    if (exitCode === 0) {
      const dockerRun = await runCommand("docker", [
        "run",
        "-d",
        "--name",
        deploymentId,
        "--network",
        deploymentDockerNetwork,
        deployment.imageTag,
      ]);

      if (dockerRun.code !== 0) {
        throw new Error(dockerRun.stderr || "docker run failed");
      }

      const containerId = dockerRun.stdout.trim().split(/\s+/).filter(Boolean).at(-1) || null;

      await prisma.deployment.update({
        where: { id: deploymentId },
        data: {
          status: DeploymentStatus.RUNNING,
          containerId,
        },
      });

      return;
    }

    await prisma.deployment.update({
      where: { id: deploymentId },
      data: { status: DeploymentStatus.FAILED },
    });
  } catch (error) {
    await prisma.deployment.update({
      where: { id: deploymentId },
      data: { status: DeploymentStatus.FAILED },
    });

    throw error;
  }
}
