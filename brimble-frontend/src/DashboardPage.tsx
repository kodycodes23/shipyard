import { useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import axios from "axios";

type DeploymentStatus = "pending" | "building" | "deploying" | "running" | "failed" | "stopped";

type Deployment = {
  id: string;
  gitUrl: string;
  status: DeploymentStatus;
  imageTag: string;
  liveUrl: string;
  appPath: string;
};

type DeploymentPayload = {
  gitUrl: string;
};

type DeploymentMode = "git" | "upload";

function isCancelable(status: DeploymentStatus): boolean {
  return status === "pending" || status === "building" || status === "deploying";
}

function isStoppable(status: DeploymentStatus): boolean {
  return status === "running";
}

function isRestartable(status: DeploymentStatus): boolean {
  return status === "stopped";
}

const statusClassMap: Record<DeploymentStatus, string> = {
  pending: "bg-amber-200 text-amber-900",
  building: "bg-blue-200 text-blue-900",
  deploying: "bg-violet-200 text-violet-900",
  running: "bg-emerald-200 text-emerald-900",
  failed: "bg-rose-200 text-rose-900",
  stopped: "bg-slate-200 text-slate-900",
};

function parseSseLines(raw: string): string[] {
  const toLines = (text: string): string[] =>
    text
      .split(/\r?\n/)
      .map((line) => line.trimEnd())
      .filter((line) => line.length > 0);

  try {
    const parsed = JSON.parse(raw) as { stream?: string; message?: string; text?: string };
    if (typeof parsed.text === "string") {
      return toLines(parsed.text);
    }

    if (!parsed.message) {
      return toLines(raw);
    }

    const stream = parsed.stream ? `[${parsed.stream}] ` : "";
    return toLines(`${stream}${parsed.message}`);
  } catch {
    return toLines(raw);
  }
}

function LogStream({ deploymentId }: { deploymentId: string }) {
  const [lines, setLines] = useState<string[]>([]);
  const preRef = useRef<HTMLPreElement | null>(null);

  useEffect(() => {
    setLines([]);
    const source = new EventSource(`/api/deployments/${deploymentId}/logs`);

    source.onmessage = (event) => {
      const next = parseSseLines(event.data);
      if (next.length === 0) {
        return;
      }

      setLines((current) => [...current, ...next]);
    };

    source.addEventListener("complete", () => {
      setLines((current) => [...current, "[system] deployment finished"]);
      source.close();
    });

    source.onerror = () => {
      setLines((current) => [...current, "[system] log stream disconnected"]);
      source.close();
    };

    return () => {
      source.close();
    };
  }, [deploymentId]);

  useEffect(() => {
    const pre = preRef.current;
    if (!pre) {
      return;
    }

    pre.scrollTop = pre.scrollHeight;
  }, [lines]);

  return (
    <pre
      ref={preRef}
      className="h-72 overflow-y-auto whitespace-pre-wrap break-words rounded-lg border border-zinc-700 bg-black p-4 font-mono text-xs leading-relaxed text-zinc-100"
    >
      {lines.length > 0 ? lines.join("\n") : "Waiting for logs..."}
    </pre>
  );
}

export default function DashboardPage() {
  const [mode, setMode] = useState<DeploymentMode>("git");
  const [gitUrl, setGitUrl] = useState("");
  const [projectFile, setProjectFile] = useState<File | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [stoppingDeploymentId, setStoppingDeploymentId] = useState<string | null>(null);
  const [stopErrorMessage, setStopErrorMessage] = useState<string | null>(null);
  const [restartingDeploymentId, setRestartingDeploymentId] = useState<string | null>(null);
  const [restartErrorMessage, setRestartErrorMessage] = useState<string | null>(null);
  const queryClient = useQueryClient();

  const deploymentsQuery = useQuery({
    queryKey: ["deployments"],
    queryFn: async () => {
      const response = await axios.get<Deployment[]>("/api/deployments");
      return response.data;
    },
    refetchInterval: 3000,
  });

  const createDeployment = useMutation({
    mutationFn: async (payload: DeploymentPayload) => {
      const response = await axios.post<Deployment>("/api/deployments", payload);
      return response.data;
    },
    onSuccess: (deployment) => {
      queryClient.invalidateQueries({ queryKey: ["deployments"] });
      setSelectedId(deployment.id);
      setGitUrl("");
    },
  });

  const uploadDeployment = useMutation({
    mutationFn: async (file: File) => {
      const formData = new FormData();
      formData.append("project", file);
      const response = await axios.post<Deployment>("/api/deployments/upload", formData, {
        headers: {
          "Content-Type": "multipart/form-data",
        },
      });

      return response.data;
    },
    onSuccess: (deployment) => {
      queryClient.invalidateQueries({ queryKey: ["deployments"] });
      setSelectedId(deployment.id);
      setProjectFile(null);
    },
  });

  const cancelDeployment = useMutation({
    mutationFn: async (deploymentId: string) => {
      await axios.post(`/api/deployments/${deploymentId}/cancel`);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["deployments"] });
    },
  });

  const stopDeployment = useMutation({
    mutationFn: async (deploymentId: string) => {
      await axios.post(`/api/deployments/${deploymentId}/stop`);
    },
    onMutate: (deploymentId) => {
      setStopErrorMessage(null);
      setStoppingDeploymentId(deploymentId);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["deployments"] });
    },
    onError: (error) => {
      if (axios.isAxiosError(error)) {
        const message =
          typeof error.response?.data?.error === "string"
            ? error.response.data.error
            : error.message;
        setStopErrorMessage(message || "Unable to stop this deployment.");
        return;
      }

      setStopErrorMessage("Unable to stop this deployment.");
    },
    onSettled: () => {
      setStoppingDeploymentId(null);
    },
  });

  const restartDeployment = useMutation({
    mutationFn: async (deploymentId: string) => {
      await axios.post(`/api/deployments/${deploymentId}/restart`);
    },
    onMutate: (deploymentId) => {
      setRestartErrorMessage(null);
      setRestartingDeploymentId(deploymentId);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["deployments"] });
    },
    onError: (error) => {
      if (axios.isAxiosError(error)) {
        const message =
          typeof error.response?.data?.error === "string"
            ? error.response.data.error
            : error.message;
        setRestartErrorMessage(message || "Unable to restart this deployment.");
        return;
      }

      setRestartErrorMessage("Unable to restart this deployment.");
    },
    onSettled: () => {
      setRestartingDeploymentId(null);
    },
  });

  const deployments = deploymentsQuery.data ?? [];

  useEffect(() => {
    if (!selectedId && deployments.length > 0) {
      setSelectedId(deployments[0].id);
    }
  }, [deployments, selectedId]);

  const selectedDeployment = useMemo(
    () => deployments.find((item) => item.id === selectedId) ?? null,
    [deployments, selectedId],
  );

  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();

    if (mode === "git") {
      const cleanUrl = gitUrl.trim();
      if (!cleanUrl) {
        return;
      }

      createDeployment.mutate({ gitUrl: cleanUrl });
      return;
    }

    if (!projectFile) {
      return;
    }

    uploadDeployment.mutate(projectFile);
  };

  return (
    <main className="mx-auto flex min-h-screen w-full max-w-6xl flex-col gap-8 p-4 md:p-8">
      <header className="rounded-2xl border border-zinc-300 bg-white/90 p-6 shadow-sm">
        <p className="text-xs font-semibold uppercase tracking-[0.2em] text-zinc-500">Brimble Deploy</p>
        <h1 className="mt-2 text-3xl font-black tracking-tight text-zinc-900 md:text-4xl">Deployment Console</h1>
        <p className="mt-2 text-sm text-zinc-600">Create deployments, track statuses, and watch live build logs.</p>
      </header>

      <section className="grid gap-6 lg:grid-cols-[1.1fr_1.4fr]">
        <div className="rounded-2xl border border-zinc-300 bg-white p-5 shadow-sm">
          <h2 className="text-lg font-bold text-zinc-900">New Deployment</h2>
          <form className="mt-4 flex flex-col gap-3" onSubmit={onSubmit}>
            <div className="inline-flex w-fit rounded-lg border border-zinc-300 bg-zinc-100 p-1 text-xs font-semibold">
              <button
                type="button"
                onClick={() => setMode("git")}
                className={`rounded-md px-3 py-1 ${mode === "git" ? "bg-white text-zinc-900 shadow-sm" : "text-zinc-500"}`}
              >
                Git URL
              </button>
              <button
                type="button"
                onClick={() => setMode("upload")}
                className={`rounded-md px-3 py-1 ${mode === "upload" ? "bg-white text-zinc-900 shadow-sm" : "text-zinc-500"}`}
              >
                Upload Project
              </button>
            </div>

            {mode === "git" ? (
              <>
                <label htmlFor="git-url" className="text-sm font-medium text-zinc-700">Git URL</label>
                <input
                  id="git-url"
                  type="url"
                  required
                  value={gitUrl}
                  onChange={(event) => setGitUrl(event.target.value)}
                  placeholder="https://github.com/owner/repo"
                  className="rounded-lg border border-zinc-300 px-3 py-2 text-sm text-zinc-900 outline-none ring-0 transition focus:border-teal-500"
                />
              </>
            ) : (
              <>
                <label htmlFor="project-upload" className="text-sm font-medium text-zinc-700">Project ZIP</label>
                <input
                  id="project-upload"
                  type="file"
                  accept=".zip"
                  required
                  onChange={(event) => {
                    const file = event.target.files?.[0] ?? null;
                    setProjectFile(file);
                  }}
                  className="rounded-lg border border-zinc-300 px-3 py-2 text-sm text-zinc-900"
                />
              </>
            )}

            <button
              type="submit"
              disabled={createDeployment.isPending || uploadDeployment.isPending}
              className="mt-2 rounded-lg bg-teal-600 px-4 py-2 text-sm font-semibold text-white transition hover:bg-teal-700 disabled:cursor-not-allowed disabled:bg-teal-300"
            >
              {createDeployment.isPending || uploadDeployment.isPending ? "Deploying..." : "Deploy"}
            </button>
          </form>
          {createDeployment.isError || uploadDeployment.isError ? (
            <p className="mt-3 text-sm text-rose-700">Failed to create deployment.</p>
          ) : null}
        </div>

        <div className="rounded-2xl border border-zinc-300 bg-white p-5 shadow-sm">
          <div className="flex items-center justify-between">
            <h2 className="text-lg font-bold text-zinc-900">Deployments</h2>
            {deploymentsQuery.isFetching ? <span className="text-xs text-zinc-500">Refreshing...</span> : null}
          </div>

          <ul className="mt-4 max-h-72 space-y-2 overflow-y-auto pr-1">
            {deployments.map((deployment) => (
              <li key={deployment.id}>
                <div
                  className={`flex items-center gap-2 rounded-lg border px-3 py-2 transition ${selectedId === deployment.id ? "border-teal-500 bg-teal-50" : "border-zinc-200 bg-zinc-50 hover:bg-zinc-100"}`}
                >
                  <button
                    type="button"
                    onClick={() => setSelectedId(deployment.id)}
                    className="flex min-w-0 flex-1 items-center justify-between text-left"
                  >
                    <span className="min-w-0">
                      <span className="block truncate text-sm font-semibold text-zinc-900">{deployment.gitUrl}</span>
                      <span className="block text-xs text-zinc-500">{deployment.imageTag}</span>
                    </span>
                    <span className={`ml-3 rounded-full px-2 py-1 text-xs font-semibold ${statusClassMap[deployment.status]}`}>
                      {deployment.status}
                    </span>
                  </button>

                  {isStoppable(deployment.status) ? (
                    <button
                      type="button"
                      onClick={() => stopDeployment.mutate(deployment.id)}
                      disabled={stoppingDeploymentId === deployment.id}
                      className="rounded-md bg-rose-600 px-2 py-1 text-xs font-semibold text-white transition hover:bg-rose-700 disabled:cursor-not-allowed disabled:bg-rose-300"
                    >
                      {stoppingDeploymentId === deployment.id ? "Stopping..." : "Stop"}
                    </button>
                  ) : null}

                  {isRestartable(deployment.status) ? (
                    <button
                      type="button"
                      onClick={() => restartDeployment.mutate(deployment.id)}
                      disabled={restartingDeploymentId === deployment.id}
                      className="rounded-md bg-indigo-600 px-2 py-1 text-xs font-semibold text-white transition hover:bg-indigo-700 disabled:cursor-not-allowed disabled:bg-indigo-300"
                    >
                      {restartingDeploymentId === deployment.id ? "Restarting..." : "Restart"}
                    </button>
                  ) : null}
                </div>
              </li>
            ))}
            {deployments.length === 0 ? <li className="text-sm text-zinc-500">No deployments yet.</li> : null}
          </ul>

          <div className="mt-4 rounded-lg border border-zinc-200 bg-zinc-50 p-3">
            <p className="text-xs font-semibold uppercase tracking-[0.16em] text-zinc-500">Deployment Details</p>
            {selectedDeployment ? (
              <>
                <dl className="mt-3 grid grid-cols-[120px_1fr] gap-y-2 text-sm">
                  <dt className="font-medium text-zinc-500">ID</dt>
                  <dd className="truncate font-mono text-zinc-800">{selectedDeployment.id}</dd>

                  <dt className="font-medium text-zinc-500">Status</dt>
                  <dd>
                    <span className={`inline-flex rounded-full px-2 py-1 text-xs font-semibold ${statusClassMap[selectedDeployment.status]}`}>
                      {selectedDeployment.status}
                    </span>
                  </dd>

                  <dt className="font-medium text-zinc-500">Image Tag</dt>
                  <dd className="truncate font-mono text-zinc-800">{selectedDeployment.imageTag}</dd>

                  <dt className="font-medium text-zinc-500">Live URL</dt>
                  <dd className="truncate">
                    <a
                      href={selectedDeployment.liveUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="text-teal-700 underline underline-offset-2"
                    >
                      {selectedDeployment.liveUrl}
                    </a>
                  </dd>

                  <dt className="font-medium text-zinc-500">Source</dt>
                  <dd className="truncate text-zinc-800">{selectedDeployment.gitUrl}</dd>
                </dl>

                <div className="mt-4 flex items-center justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => restartDeployment.mutate(selectedDeployment.id)}
                    disabled={!isRestartable(selectedDeployment.status) || restartingDeploymentId === selectedDeployment.id}
                    className="rounded-lg bg-indigo-600 px-3 py-2 text-xs font-semibold text-white transition hover:bg-indigo-700 disabled:cursor-not-allowed disabled:bg-indigo-300"
                  >
                    {restartingDeploymentId === selectedDeployment.id ? "Restarting..." : "Restart Deployment"}
                  </button>

                  <button
                    type="button"
                    onClick={() => stopDeployment.mutate(selectedDeployment.id)}
                    disabled={!isStoppable(selectedDeployment.status) || stoppingDeploymentId === selectedDeployment.id}
                    className="rounded-lg bg-rose-700 px-3 py-2 text-xs font-semibold text-white transition hover:bg-rose-800 disabled:cursor-not-allowed disabled:bg-rose-300"
                  >
                    {stoppingDeploymentId === selectedDeployment.id ? "Stopping..." : "Stop Deployment"}
                  </button>

                  <button
                    type="button"
                    onClick={() => cancelDeployment.mutate(selectedDeployment.id)}
                    disabled={!isCancelable(selectedDeployment.status) || cancelDeployment.isPending}
                    className="rounded-lg bg-rose-600 px-3 py-2 text-xs font-semibold text-white transition hover:bg-rose-700 disabled:cursor-not-allowed disabled:bg-rose-300"
                  >
                    {cancelDeployment.isPending ? "Canceling..." : "Cancel Deployment"}
                  </button>
                </div>

                {cancelDeployment.isError ? (
                  <p className="mt-2 text-right text-xs text-rose-700">Unable to cancel this deployment.</p>
                ) : null}

                {stopDeployment.isError ? (
                  <p className="mt-2 text-right text-xs text-rose-700">{stopErrorMessage ?? "Unable to stop this deployment."}</p>
                ) : null}

                {restartDeployment.isError ? (
                  <p className="mt-2 text-right text-xs text-rose-700">{restartErrorMessage ?? "Unable to restart this deployment."}</p>
                ) : null}
              </>
            ) : (
              <p className="mt-2 text-sm text-zinc-500">Choose a deployment to view details.</p>
            )}
          </div>
        </div>
      </section>

      <section className="rounded-2xl border border-zinc-300 bg-zinc-950 p-4 shadow-sm">
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-lg font-bold text-zinc-100">Live Logs</h2>
          {selectedDeployment ? (
            <span className="text-xs text-zinc-400">{selectedDeployment.imageTag}</span>
          ) : (
            <span className="text-xs text-zinc-400">Select a deployment</span>
          )}
        </div>

        {selectedId ? (
          <LogStream deploymentId={selectedId} />
        ) : (
          <pre className="h-72 rounded-lg border border-zinc-700 bg-black p-4 text-xs text-zinc-400">No deployment selected.</pre>
        )}
      </section>
    </main>
  );
}
