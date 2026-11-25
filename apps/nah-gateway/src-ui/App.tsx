import { useCallback, useEffect, useState } from "react";
import { BrowserRouter, Routes, Route, useLocation } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { api } from "./api";
import { Badge, Button, Panel, StatusDot, Stat, Sparkline, StatRow } from "./components";

/**
 * The shell: the same chrome as the Studio — grid field, violet glow in the
 * corner, mono eyebrows, hairlines — so this reads as part of the product rather
 * than as a tool bolted onto it.
 */

/**
 * The nav is a set of places you can be.
 *
 * There are 5 views, mapped to ⌘1–⌘5.
 */
type NavView =
	| "overview"
	| "usage"
	| "clients"
	| "models"
	| "settings";

type View = NavView;

const NAV: Array<{ id: NavView; label: string; hint: string }> = [
	{ id: "overview", label: "overview", hint: "volume, errors, spend, latency" },
	{ id: "usage", label: "usage", hint: "every request, filterable" },
	{ id: "clients", label: "clients", hint: "connected apps and their status" },
	{ id: "models", label: "models", hint: "by model and provider" },
	{ id: "settings", label: "settings", hint: "gateway config, env, endpoints" },
];

function App() {
	const { data: info } = useQuery({ queryKey: ["info"], queryFn: api.info });
	const { data: overview } = useQuery({ queryKey: ["overview"], queryFn: () => api.overview() });
	const { data: clients } = useQuery({ queryKey: ["clients", "list"], queryFn: () => api.listClients() });

	const location = useLocation();
	const view = (location.pathname.slice(1) || "overview") as View;

	// Digits, so ⌘1..⌘5 moves between views without reaching for the mouse.
	useEffect(() => {
		const onKey = (event: KeyboardEvent) => {
			if (!(event.metaKey || event.ctrlKey)) return;
			const index = Number(event.key) - 1;
			if (Number.isInteger(index) && NAV[index]) {
				event.preventDefault();
				window.location.href = `/${NAV[index].id}`;
			}
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, []);

	const activeNav: NavView | null = view;

	const live = clients?.filter((c) => c.status === "connected").length ?? 0;
	const totalClients = clients?.length ?? 0;

	return (
		<div className="relative min-h-screen">
			{/* The docs page's backdrop, at the docs page's opacity. */}
			<div className="grid-field pointer-events-none fixed inset-0 -z-10" />
			<div className="pointer-events-none fixed -top-48 -right-40 -z-10 size-[42rem] rounded-full bg-violet-500/[0.09] blur-[130px]" />

			<div className="grid min-h-screen grid-cols-1 lg:grid-cols-[228px_minmax(0,1fr)]">
				<aside className="flex flex-col gap-6 border-b border-white/[0.08] px-4 py-5 lg:sticky lg:top-0 lg:h-screen lg:border-r lg:border-b-0 lg:px-5 lg:py-6">
					<div>
						<a
							href="/"
							className="flex items-center gap-2.5 text-sm font-semibold tracking-tight text-zinc-100"
						>
							<span className="grid size-7 place-items-center rounded-lg border border-white/10 bg-white/[0.06] font-mono text-xs">
								n.
							</span>
							nah
							<span className="text-zinc-600">gateway</span>
						</a>
						<p className="mt-2 text-[11px] leading-4 text-zinc-600">
							Every LLM call on this machine, its tokens and what they cost.
						</p>
					</div>

					<nav
						className="flex gap-1 overflow-x-auto lg:flex-col"
						aria-label="Views"
					>
						{NAV.map((item, index) => (
							<button
								key={item.id}
								type="button"
								onClick={() => (window.location.href = `/${item.id}`)}
								aria-current={activeNav === item.id ? "page" : undefined}
								className={`group shrink-0 rounded-lg px-2.5 py-2 text-left transition ${
									activeNav === item.id
										? "bg-white/[0.07] text-white"
										: "text-zinc-500 hover:bg-white/[0.04] hover:text-zinc-200"
								}`}
							>
								<span className="flex items-baseline gap-2">
									<span className="text-xs">{item.label}</span>
									<span className="eyebrow opacity-0 transition group-hover:opacity-100">
										⌘{index + 1}
									</span>
								</span>
								<span className="hidden text-[10px] leading-4 text-zinc-600 lg:block">
									{item.hint}
								</span>
							</button>
						))}
					</nav>

					<div className="mt-auto hidden flex-col gap-2 lg:flex">
						<div className="flex items-center gap-2">
							<StatusDot status={info?.token ? "connected" : "disconnected"} />
							<span className="eyebrow">
								{info?.token ? "auth enabled" : "no auth"}
							</span>
						</div>
						<div className="flex items-center gap-2">
							<StatusDot status={live > 0 ? "connected" : "idle"} />
							<span className="eyebrow">
								{live} active · {totalClients} known
							</span>
						</div>
						{info && (
							<span className="eyebrow truncate text-zinc-700" title={info.cwd}>
								v{info.version}
							</span>
						)}
					</div>
				</aside>

				<main className="min-w-0 px-4 py-6 sm:px-8 lg:px-10 lg:py-8">
					<header className="mb-6 flex flex-wrap items-end justify-between gap-3 border-b border-white/[0.08] pb-4">
						<div className="min-w-0">
							<p className="eyebrow">{NAV.find((item) => item.id === view)?.label ?? "overview"}</p>
							<h1 className="mt-1.5 truncate text-xl font-medium tracking-tight text-zinc-100">
								{view === "overview" && "How the spend is going"}
								{view === "usage" && "Every request, in detail"}
								{view === "clients" && "Connected apps and what they cost"}
								{view === "models" && "By model and provider"}
								{view === "settings" && "Gateway configuration"}
							</h1>
						</div>
						<div className="flex flex-wrap items-center gap-2">
							<Badge tone={info?.token ? "good" : "warn"}>
								{info?.token ? "auth on" : "auth off"}
							</Badge>
							<Badge tone="neutral">read-only</Badge>
							{info && info.cwd && (
								<span className="eyebrow truncate text-zinc-700 max-w-[180px]" title={info.cwd}>
									{info.cwd}
								</span>
							)}
						</div>
					</header>

					<Routes>
						<Route path="/" element={<Overview />} />
						<Route path="/usage" element={<Usage />} />
						<Route path="/clients" element={<Clients />} />
						<Route path="/models" element={<Models />} />
						<Route path="/settings" element={<Settings />} />
					</Routes>
				</main>
			</div>
		</div>
	);
}

/* View components below */

function Overview() {
	const { data: overview } = useQuery({ queryKey: ["overview"], queryFn: () => api.overview({ buckets: 24 }) });
	const { data: byModel } = useQuery({ queryKey: ["usage", "by-model"], queryFn: api.usageByModel });
	const { data: byProvider } = useQuery({ queryKey: ["usage", "by-provider"], queryFn: api.usageByProvider });
	const { data: byClient } = useQuery({ queryKey: ["usage", "by-client"], queryFn: api.usageByClient });

	if (!overview) return <div className="animate-pulse">Loading...</div>;

	const requests = overview.requests ?? 0;
	const totalTokens = overview.totalTokens ?? 0;
	const inputTokens = overview.inputTokens ?? 0;
	const outputTokens = overview.outputTokens ?? 0;
	const totalCostUsd = overview.totalCostUsd ?? 0;
	const avgLatencyMs = overview.avgLatencyMs ?? 0;

	return (
		<div className="space-y-6">
			<div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
				<Stat
					label="Total Requests"
					value={requests.toLocaleString()}
					spark={overview.timeseries?.map((p) => p.requests) ?? []}
				/>
				<Stat
					label="Total Tokens"
					value={formatNumber(totalTokens)}
					detail={`${formatNumber(inputTokens)} in · ${formatNumber(outputTokens)} out`}
					spark={overview.timeseries?.map((p) => p.totalTokens) ?? []}
				/>
				<Stat
					label="Total Cost"
					value={`$${totalCostUsd.toFixed(4)}`}
					spark={overview.timeseries?.map((p) => Math.round(p.totalCostUsd * 10000)) ?? []}
					tone={totalCostUsd > 100 ? "warn" : "default"}
				/>
				<Stat
					label="Avg Latency"
					value={`${avgLatencyMs}ms`}
					tone={avgLatencyMs > 5000 ? "warn" : "default"}
				/>
			</div>

			<div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
				<Panel title="Usage Over Time" subtitle="Last 24 hours">
					<div className="h-48">
						<Sparkline
							data={overview.timeseries?.map((p) => ({ x: p.t, y: p.totalTokens })) ?? []}
							color="violet-300"
						/>
					</div>
				</Panel>

				<Panel title="Cost Over Time" subtitle="Last 24 hours">
					<div className="h-48">
						<Sparkline
							data={overview.timeseries?.map((p) => ({ x: p.t, y: p.totalCostUsd * 10000 })) ?? []}
							color="amber-300"
						/>
					</div>
				</Panel>
			</div>

			<div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
				<Panel title="By Model" subtitle={byModel?.length ? `${byModel.length} models` : "No data"}>
					<div className="space-y-3 max-h-96 overflow-y-auto">
						{byModel?.slice(0, 10).map((m) => (
							<div key={m.model} className="flex items-center justify-between p-3 bg-white/[0.02] rounded-lg">
								<div className="flex-1 min-w-0">
									<p className="font-medium truncate text-sm">{m.model}</p>
									<p className="text-xs text-zinc-500">{m.requests} req · {formatNumber(m.totalTokens)} tok</p>
								</div>
								<div className="text-right ml-4">
									<p className="font-medium text-emerald-300">${m.totalCostUsd.toFixed(4)}</p>
									<p className="text-xs text-zinc-500">{m.avgLatencyMs}ms avg</p>
								</div>
							</div>
						))}
						{!byModel?.length && <p className="text-zinc-500 text-center py-8">No model usage yet</p>}
					</div>
				</Panel>

				<Panel title="By Provider" subtitle={byProvider?.length ? `${byProvider.length} providers` : "No data"}>
					<div className="space-y-3 max-h-96 overflow-y-auto">
						{byProvider?.map((p) => (
							<div key={p.provider} className="flex items-center justify-between p-3 bg-white/[0.02] rounded-lg">
								<div className="flex-1 min-w-0">
									<p className="font-medium text-sm capitalize">{p.provider}</p>
									<p className="text-xs text-zinc-500">{p.requests} req · {formatNumber(p.totalTokens)} tok</p>
								</div>
								<div className="text-right ml-4">
									<p className="font-medium text-emerald-300">${p.totalCostUsd.toFixed(4)}</p>
								</div>
							</div>
						))}
						{!byProvider?.length && <p className="text-zinc-500 text-center py-8">No provider usage yet</p>}
					</div>
				</Panel>

				<Panel title="By Client" subtitle={byClient?.length ? `${byClient.length} clients` : "No data"}>
					<div className="space-y-3 max-h-96 overflow-y-auto">
						{byClient?.slice(0, 10).map((c) => (
							<div key={c.clientId} className="flex items-center justify-between p-3 bg-white/[0.02] rounded-lg">
								<div className="flex-1 min-w-0">
									<p className="font-medium truncate text-sm">{c.clientName}</p>
									<p className="text-xs text-zinc-500">{c.requests} req · {formatNumber(c.totalTokens)} tok</p>
								</div>
								<div className="text-right ml-4">
									<p className="font-medium text-emerald-300">${c.totalCostUsd.toFixed(4)}</p>
								</div>
							</div>
						))}
						{!byClient?.length && <p className="text-zinc-500 text-center py-8">No client usage yet</p>}
					</div>
				</Panel>
			</div>
		</div>
	);
}

function Usage() {
	const [filters, setFilters] = useState({
		limit: 100,
		clientId: "",
		model: "",
		provider: "",
		since: "",
		until: "",
	});

	const { data: usage, isLoading } = useQuery({
		queryKey: ["usage", "list", filters],
		queryFn: () => api.listUsage(filters),
	});

	const { data: summary } = useQuery({
		queryKey: ["usage", "summary", filters],
		queryFn: () => api.usageSummary(filters),
	});

	const { data: byModel } = useQuery({
		queryKey: ["usage", "by-model", filters],
		queryFn: () => api.usageByModel(filters),
	});

	const { data: byProvider } = useQuery({
		queryKey: ["usage", "by-provider", filters],
		queryFn: () => api.usageByProvider(filters),
	});

	return (
		<div className="space-y-6">
			<header className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4">
				<div>
					<h1 className="text-xl font-medium tracking-tight text-zinc-100">Usage Details</h1>
					<p className="text-zinc-500 mt-0.5">Detailed breakdown of all LLM requests</p>
				</div>
				<div className="flex items-center gap-2">
					<select
						value={filters.since}
						onChange={(e) => setFilters((f) => ({ ...f, since: e.target.value, until: f.until }))}
						className="px-3 py-2 rounded-lg border border-white/[0.08] bg-black/40 text-xs text-zinc-200 placeholder:text-zinc-600 focus:border-violet-300/40 focus:outline-none"
					>
						<option value="">All time</option>
						<option value={String(Date.now() - 24 * 60 * 60 * 1000)}>Last 24 hours</option>
						<option value={String(Date.now() - 7 * 24 * 60 * 60 * 1000)}>Last 7 days</option>
					</select>
				</div>
			</header>

			{summary && (
				<div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
					<StatRow label="Requests" value={summary.requests.toLocaleString()} />
					<StatRow label="Total Tokens" value={formatNumber(summary.totalTokens)} detail={`${formatNumber(summary.inputTokens)} in / ${formatNumber(summary.outputTokens)} out`} />
					<StatRow label="Total Cost" value={`$${summary.totalCostUsd.toFixed(4)}`} />
					<StatRow label="Avg Latency" value={`${summary.avgLatencyMs}ms`} />
				</div>
			)}

			<div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
				<Panel title="Filters" className="lg:col-span-1">
					<div className="space-y-4">
						<div>
							<label className="eyebrow">Client ID</label>
							<input
								type="text"
								value={filters.clientId}
								onChange={(e) => setFilters((f) => ({ ...f, clientId: e.target.value }))}
								placeholder="Filter by client..."
								className="w-full mt-1.5 rounded-lg border border-white/[0.08] bg-black/40 px-2.5 py-1.5 text-xs text-zinc-200 placeholder:text-zinc-600 focus:border-violet-300/40 focus:outline-none"
							/>
						</div>
						<div>
							<label className="eyebrow">Model</label>
							<input
								type="text"
								value={filters.model}
								onChange={(e) => setFilters((f) => ({ ...f, model: e.target.value }))}
								placeholder="Filter by model..."
								className="w-full mt-1.5 rounded-lg border border-white/[0.08] bg-black/40 px-2.5 py-1.5 text-xs text-zinc-200 placeholder:text-zinc-600 focus:border-violet-300/40 focus:outline-none"
							/>
						</div>
						<div>
							<label className="eyebrow">Provider</label>
							<input
								type="text"
								value={filters.provider}
								onChange={(e) => setFilters((f) => ({ ...f, provider: e.target.value }))}
								placeholder="Filter by provider..."
								className="w-full mt-1.5 rounded-lg border border-white/[0.08] bg-black/40 px-2.5 py-1.5 text-xs text-zinc-200 placeholder:text-zinc-600 focus:border-violet-300/40 focus:outline-none"
							/>
						</div>
						<div className="pt-4 border-t border-white/[0.06]">
							<Button variant="ghost" onClick={() => setFilters({ limit: 100, clientId: "", model: "", provider: "", since: "", until: "" })} className="w-full">
								clear all filters
							</Button>
						</div>
					</div>
				</Panel>

				<Panel title="By Model" className="lg:col-span-1">
					<div className="space-y-2 max-h-96 overflow-y-auto">
						{byModel?.map((m) => (
							<div key={m.model} className="p-3 bg-white/[0.02] rounded-lg">
								<p className="font-medium truncate text-sm">{m.model}</p>
								<div className="flex items-center justify-between text-xs text-zinc-500 mt-1">
									<span>{m.requests} req</span>
									<span>{formatNumber(m.totalTokens)} tok</span>
									<span className="text-emerald-300">${m.totalCostUsd.toFixed(4)}</span>
								</div>
							</div>
						))}
						{!byModel?.length && <p className="text-zinc-500 text-center py-8">No data</p>}
					</div>
				</Panel>

				<Panel title="By Provider" className="lg:col-span-1">
					<div className="space-y-2 max-h-96 overflow-y-auto">
						{byProvider?.map((p) => (
							<div key={p.provider} className="p-3 bg-white/[0.02] rounded-lg">
								<p className="font-medium capitalize text-sm">{p.provider}</p>
								<div className="flex items-center justify-between text-xs text-zinc-500 mt-1">
									<span>{p.requests} req</span>
									<span>{formatNumber(p.totalTokens)} tok</span>
									<span className="text-emerald-300">${p.totalCostUsd.toFixed(4)}</span>
								</div>
							</div>
						))}
						{!byProvider?.length && <p className="text-zinc-500 text-center py-8">No data</p>}
					</div>
				</Panel>
			</div>

			<Panel title="Recent Requests" subtitle={usage ? `${usage.length} requests` : "Loading..."}>
				{isLoading ? (
					<div className="flex justify-center py-8">Loading...</div>
				) : (
					<div className="overflow-x-auto">
						<table className="w-full text-sm">
							<thead>
								<tr className="border-b border-white/[0.06] text-left text-xs text-zinc-500 uppercase tracking-wider">
									<th className="pb-3 px-2">Time</th>
									<th className="pb-3 px-2">Client</th>
									<th className="pb-3 px-2">Model</th>
									<th className="pb-3 px-2">Provider</th>
									<th className="pb-3 px-2 text-right">In Tokens</th>
									<th className="pb-3 px-2 text-right">Out Tokens</th>
									<th className="pb-3 px-2 text-right">Cost</th>
									<th className="pb-3 px-2 text-right">Latency</th>
									<th className="pb-3 px-2">Request ID</th>
								</tr>
							</thead>
							<tbody className="divide-y divide-white/[0.04]">
								{usage?.map((row, i) => {
									return (
										<tr key={i} className="hover:bg-white/[0.02] transition-colors">
											<td className="py-3 px-2 text-zinc-400">{formatTime(row.timestamp)}</td>
											<td className="py-3 px-2 text-zinc-300 font-mono text-xs">{row.clientId.slice(0, 12)}…</td>
											<td className="py-3 px-2 text-zinc-100">{row.model}</td>
											<td className="py-3 px-2"><Badge tone={providerTone(row.provider)}>{row.provider}</Badge></td>
											<td className="py-3 px-2 text-right text-zinc-400 font-mono tabular-nums">{formatNumber(row.inputTokens)}</td>
											<td className="py-3 px-2 text-right text-zinc-400 font-mono tabular-nums">{formatNumber(row.outputTokens)}</td>
											<td className="py-3 px-2 text-right text-emerald-300 font-mono tabular-nums">${row.costUsd.toFixed(6)}</td>
											<td className="py-3 px-2 text-right text-zinc-500 font-mono tabular-nums">{row.latencyMs}ms</td>
											<td className="py-3 px-2 font-mono text-[10px] text-zinc-600">{row.requestId}</td>
										</tr>
									);
								})}
								{!usage?.length && (
									<tr>
										<td colSpan={9} className="text-center py-8 text-zinc-500">No requests</td>
									</tr>
								)}
							</tbody>
						</table>
					</div>
				)}
			</Panel>
		</div>
	);
}

function Clients() {
	const { data: clients, isLoading } = useQuery({
		queryKey: ["clients", "list"],
		queryFn: () => api.listClients(),
	});

	return (
		<div className="space-y-6">
			<header>
				<h1 className="text-xl font-medium tracking-tight text-zinc-100">Clients</h1>
				<p className="text-zinc-500 mt-0.5">Connected applications and their usage</p>
			</header>

			<Panel title="Connected Clients" subtitle={clients ? `${clients.length} clients` : "Loading..."}>
				{isLoading ? (
					<div className="flex justify-center py-8">Loading...</div>
				) : (
					<div className="overflow-x-auto">
						<table className="w-full text-sm">
							<thead>
								<tr className="border-b border-white/[0.06] text-left text-xs text-zinc-500 uppercase tracking-wider">
									<th className="pb-3 px-2">Name</th>
									<th className="pb-3 px-2">Status</th>
									<th className="pb-3 px-2">Model</th>
									<th className="pb-3 px-2">Provider</th>
									<th className="pb-3 px-2">Started</th>
									<th className="pb-3 px-2">Last Seen</th>
								</tr>
							</thead>
<tbody className="divide-y divide-white/[0.04]">
								{clients?.map((row, i) => {
									return (
										<tr key={i} className="hover:bg-white/[0.02] transition-colors">
											<td className="py-3 px-2">
												<div>
													<p className="font-medium text-sm">{row.name}</p>
													<p className="text-xs text-zinc-500 truncate max-w-xs">{row.cwd}</p>
												</div>
											</td>
											<td className="py-3 px-2">
												<div className="flex items-center gap-1.5">
													<StatusDot status={row.status} />
													<span className="text-xs capitalize">{row.status}</span>
												</div>
											</td>
											<td className="py-3 px-2 text-zinc-300">{row.model ?? <span className="text-zinc-500">—</span>}</td>
											<td className="py-3 px-2">
												{row.provider ? (
													<Badge tone={providerTone(row.provider)}>{row.provider}</Badge>
												) : (
													<span className="text-zinc-500">—</span>
												)}
											</td>
											<td className="py-3 px-2 text-zinc-400">{formatTime(row.startedAt)}</td>
											<td className="py-3 px-2 text-zinc-400">{formatTime(row.lastSeenAt)}</td>
										</tr>
									);
								})}
								{!clients?.length && (
									<tr>
										<td colSpan={6} className="text-center py-8 text-zinc-500">No clients connected</td>
									</tr>
								)}
							</tbody>
						</table>
					</div>
				)}
			</Panel>
		</div>
	);
}

function Models() {
	const { data: byModel } = useQuery({
		queryKey: ["usage", "by-model"],
		queryFn: api.usageByModel,
	});

	const { data: byProvider } = useQuery({
		queryKey: ["usage", "by-provider"],
		queryFn: api.usageByProvider,
	});

	return (
		<div className="space-y-6">
			<header>
				<h1 className="text-xl font-medium tracking-tight text-zinc-100">Models</h1>
				<p className="text-zinc-500 mt-0.5">Usage breakdown by model and provider</p>
			</header>

			<div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
				<Panel title="Model Usage" subtitle={byModel ? `${byModel.length} models` : "Loading..."}>
					<div className="overflow-x-auto">
						<table className="w-full text-sm">
							<thead>
								<tr className="border-b border-white/[0.06] text-left text-xs text-zinc-500 uppercase tracking-wider">
									<th className="pb-3 px-2">Model</th>
									<th className="pb-3 px-2">Provider</th>
									<th className="pb-3 px-2 text-right">Requests</th>
									<th className="pb-3 px-2 text-right">Total Tokens</th>
									<th className="pb-3 px-2 text-right">Input</th>
									<th className="pb-3 px-2 text-right">Output</th>
									<th className="pb-3 px-2 text-right">Cost</th>
									<th className="pb-3 px-2 text-right">Avg Latency</th>
								</tr>
							</thead>
							<tbody className="divide-y divide-white/[0.04]">
								{byModel?.map((row, i) => {
									return (
										<tr key={i} className="hover:bg-white/[0.02] transition-colors">
											<td className="py-3 px-2"><code className="text-sm bg-white/[0.04] px-2 py-1 rounded font-mono text-xs">{row.model}</code></td>
											<td className="py-3 px-2"><Badge tone={providerTone(row.provider)}>{row.provider}</Badge></td>
											<td className="py-3 px-2 text-right font-mono tabular-nums">{row.requests.toLocaleString()}</td>
											<td className="py-3 px-2 text-right font-mono tabular-nums">{formatNumber(row.totalTokens)}</td>
											<td className="py-3 px-2 text-right font-mono tabular-nums">{formatNumber(row.inputTokens)}</td>
											<td className="py-3 px-2 text-right font-mono tabular-nums">{formatNumber(row.outputTokens)}</td>
											<td className="py-3 px-2 text-right text-emerald-300 font-mono tabular-nums">${row.totalCostUsd.toFixed(6)}</td>
											<td className="py-3 px-2 text-right text-zinc-500 font-mono tabular-nums">{row.avgLatencyMs}ms</td>
										</tr>
									);
								})}
								{!byModel?.length && (
									<tr>
										<td colSpan={8} className="text-center py-8 text-zinc-500">No model usage yet</td>
									</tr>
								)}
							</tbody>
						</table>
					</div>
				</Panel>

				<Panel title="Provider Summary" subtitle={byProvider ? `${byProvider.length} providers` : "Loading..."}>
					<div className="overflow-x-auto">
						<table className="w-full text-sm">
							<thead>
								<tr className="border-b border-white/[0.06] text-left text-xs text-zinc-500 uppercase tracking-wider">
									<th className="pb-3 px-2">Provider</th>
									<th className="pb-3 px-2 text-right">Requests</th>
									<th className="pb-3 px-2 text-right">Total Tokens</th>
									<th className="pb-3 px-2 text-right">Total Cost</th>
								</tr>
							</thead>
							<tbody className="divide-y divide-white/[0.04]">
								{byProvider?.map((row, i) => {
									return (
										<tr key={i} className="hover:bg-white/[0.02] transition-colors">
											<td className="py-3 px-2">
												<div className="flex items-center gap-2">
													<Badge tone={providerTone(row.provider)}>{row.provider}</Badge>
												</div>
											</td>
											<td className="py-3 px-2 text-right font-mono tabular-nums">{row.requests.toLocaleString()}</td>
											<td className="py-3 px-2 text-right font-mono tabular-nums">{formatNumber(row.totalTokens)}</td>
											<td className="py-3 px-2 text-right text-emerald-300 font-mono tabular-nums">${row.totalCostUsd.toFixed(6)}</td>
										</tr>
									);
								})}
								{!byProvider?.length && (
									<tr>
										<td colSpan={4} className="text-center py-8 text-zinc-500">No provider data yet</td>
									</tr>
								)}
							</tbody>
						</table>
					</div>
				</Panel>
			</div>

			{byModel && byModel.length > 0 && (
				<Panel title="Model Comparison" subtitle="Token distribution">
					<div className="space-y-3">
						{byModel.slice(0, 10).map((m) => (
							<ModelBar key={m.model} model={m} maxTokens={byModel[0]?.totalTokens ?? 1} />
						))}
					</div>
				</Panel>
			)}
		</div>
	);
}

function Settings() {
	const { data: info } = useQuery({ queryKey: ["info"], queryFn: api.info });
	const { data: overview } = useQuery({ queryKey: ["overview"], queryFn: () => api.overview() });

	return (
		<div className="space-y-6 max-w-3xl">
			<header>
				<h1 className="text-xl font-medium tracking-tight text-zinc-100">Settings</h1>
				<p className="text-zinc-500 mt-0.5">Gateway configuration and information</p>
			</header>

			<Panel title="Gateway Info">
				<dl className="grid grid-cols-2 gap-4">
					<dt className="text-zinc-500">Service</dt>
					<dd className="font-mono text-zinc-100">{info?.service ?? "—"}</dd>
					<dt className="text-zinc-500">Version</dt>
					<dd className="font-mono text-zinc-100">{info?.version ?? "—"}</dd>
					<dt className="text-zinc-500">Workspace</dt>
					<dd className="font-mono text-zinc-100 truncate">{info?.cwd ?? "—"}</dd>
					<dt className="text-zinc-500">Auth Token</dt>
					<dd className="font-mono text-zinc-100">{info?.token ? "Enabled" : "Disabled"}</dd>
				</dl>
			</Panel>

			<Panel title="Database Statistics" subtitle={overview ? `${overview.requests} requests tracked` : "Loading..."}>
				<dl className="grid grid-cols-2 md:grid-cols-4 gap-4">
					<StatItem label="Total Requests" value={overview?.requests?.toLocaleString() ?? "—"} />
					<StatItem label="Total Tokens" value={overview ? formatNumber(overview.totalTokens ?? 0) : "—"} />
					<StatItem label="Input Tokens" value={overview ? formatNumber(overview.inputTokens ?? 0) : "—"} />
					<StatItem label="Output Tokens" value={overview ? formatNumber(overview.outputTokens ?? 0) : "—"} />
					<StatItem label="Total Cost" value={overview ? `$${(overview.totalCostUsd ?? 0).toFixed(4)}` : "—"} />
					<StatItem label="Avg Latency" value={overview ? `${overview.avgLatencyMs ?? 0}ms` : "—"} />
				</dl>
			</Panel>

			<Panel title="Environment Variables" subtitle="Required for proxy functionality">
				<div className="space-y-3">
					{ENV_VARS.map((v) => (
						<EnvVarRow key={v.key} envKey={v.key} description={v.description} required={v.required} />
					))}
				</div>
			</Panel>

			<Panel title="API Endpoints" subtitle="Use these endpoints to integrate with the gateway">
				<div className="space-y-3 font-mono text-sm">
					<EndpointRow method="GET" path="/api/health" description="Health check" />
					<EndpointRow method="GET" path="/api/info" description="Gateway information" />
					<EndpointRow method="GET" path="/api/overview" description="Usage overview with optional time series" />
					<EndpointRow method="GET" path="/api/usage" description="List usage records with filters" />
					<EndpointRow method="GET" path="/api/usage/summary" description="Aggregated usage statistics" />
					<EndpointRow method="GET" path="/api/usage/by-model" description="Usage grouped by model" />
					<EndpointRow method="GET" path="/api/usage/by-provider" description="Usage grouped by provider" />
					<EndpointRow method="GET" path="/api/usage/by-client" description="Usage grouped by client" />
					<EndpointRow method="GET" path="/api/clients" description="List connected clients" />
					<EndpointRow method="POST" path="/api/clients" description="Register a new client" />
					<EndpointRow method="GET" path="/api/stream" description="Server-sent events stream" />
				</div>
			</Panel>

			<Panel title="Proxy Configuration" subtitle="Configure the LLM proxy server">
				<div className="space-y-4">
					<ProxyConfigRow name="OpenAI" envVar="OPENAI_API_KEY" baseUrl="OPENAI_BASE_URL" defaultUrl="https://api.openai.com/v1" />
					<ProxyConfigRow name="Anthropic" envVar="ANTHROPIC_API_KEY" baseUrl="ANTHROPIC_BASE_URL" defaultUrl="https://api.anthropic.com/v1" />
					<ProxyConfigRow name="Google" envVar="GOOGLE_API_KEY" baseUrl="GOOGLE_BASE_URL" defaultUrl="https://generativelanguage.googleapis.com/v1beta" />
					<ProxyConfigRow name="Azure OpenAI" envVar="AZURE_OPENAI_API_KEY" baseUrl="AZURE_OPENAI_ENDPOINT" defaultUrl="(your endpoint)" />
				</div>
			</Panel>
		</div>
	);
}

/* Helper components */

function ModelBar({ model, maxTokens }: { model: { model: string; totalTokens: number; totalCostUsd: number }; maxTokens: number }) {
	const width = maxTokens > 0 ? (model.totalTokens / maxTokens) * 100 : 0;
	return (
		<div className="p-3 bg-white/[0.02] rounded-lg">
			<div className="flex items-center justify-between mb-2">
				<div className="flex-1 min-w-0">
					<p className="font-medium truncate text-sm">{model.model}</p>
				</div>
				<div className="text-right ml-4 text-sm">
					<p className="text-emerald-300">${model.totalCostUsd.toFixed(4)}</p>
					<p className="text-zinc-500">{formatNumber(model.totalTokens)} tokens</p>
				</div>
			</div>
			<div className="h-2 bg-white/[0.04] rounded-full overflow-hidden">
				<div
					className="h-full bg-violet-400 rounded-full transition-all duration-500"
					style={{ width: `${width}%` }}
				/>
			</div>
		</div>
	);
}

function StatItem({ label, value }: { label: string; value: string }) {
	return (
		<div className="p-3 bg-white/[0.02] rounded-lg">
			<dt className="text-xs text-zinc-500 uppercase tracking-wider">{label}</dt>
			<dd className="text-lg font-medium text-zinc-100 mt-1">{value}</dd>
		</div>
	);
}

function EnvVarRow({ envKey, description, required }: { envKey: string; description: string; required: boolean }) {
	const value = import.meta.env[envKey];
	const isSet = !!value;
	return (
		<div className="flex items-center justify-between p-3 bg-white/[0.02] rounded-lg">
			<div className="flex items-center gap-3">
				<code className="text-sm bg-white/[0.04] px-2 py-1 rounded">{envKey}</code>
				<span className={`text-xs px-2 py-0.5 rounded ${isSet ? "bg-emerald-900/30 text-emerald-300" : "bg-rose-900/30 text-rose-300"}`}>
					{isSet ? "Set" : "Not set"}
				</span>
			</div>
			<div className="flex items-center gap-2 text-sm text-zinc-500">
				<span>{description}</span>
				{required && <span className="text-rose-400">(required)</span>}
			</div>
		</div>
	);
}

function EndpointRow({ method, path, description }: { method: string; path: string; description: string }) {
	return (
		<div className="flex items-center gap-3 p-3 bg-white/[0.02] rounded-lg">
			<span className={`px-2 py-0.5 text-xs font-medium rounded ${method === "GET" ? "bg-blue-900/30 text-blue-300" : "bg-emerald-900/30 text-emerald-300"}`}>
				{method}
			</span>
			<code className="text-sm flex-1">{path}</code>
			<span className="text-zinc-500 text-sm">{description}</span>
		</div>
	);
}

function ProxyConfigRow({ name, envVar, baseUrl, defaultUrl }: { name: string; envVar: string; baseUrl: string; defaultUrl: string }) {
	const apiKey = import.meta.env[envVar];
	const customUrl = import.meta.env[baseUrl];
	return (
		<div className="p-3 bg-white/[0.02] rounded-lg">
			<div className="flex items-center justify-between mb-2">
				<span className="font-medium">{name}</span>
				<span className={`text-xs px-2 py-0.5 rounded ${apiKey ? "bg-emerald-900/30 text-emerald-300" : "bg-rose-900/30 text-rose-300"}`}>
					{apiKey ? "Configured" : "Not configured"}
				</span>
			</div>
			<div className="text-sm text-zinc-500 space-y-1">
				<p><code>{envVar}</code>: {apiKey ? "••••••••" : "not set"}</p>
				<p><code>{baseUrl}</code>: {customUrl ?? defaultUrl}</p>
			</div>
		</div>
	);
}

const ENV_VARS = [
	{ key: "NAH_GATEWAY_TOKEN", description: "Auth token for API access (optional)", required: false },
	{ key: "NAH_GATEWAY_DB", description: "Database path (default: ~/.nah/gateway.db)", required: false },
	{ key: "OPENAI_API_KEY", description: "OpenAI API key for proxy", required: false },
	{ key: "ANTHROPIC_API_KEY", description: "Anthropic API key for proxy", required: false },
	{ key: "GOOGLE_API_KEY", description: "Google API key for proxy", required: false },
	{ key: "AZURE_OPENAI_API_KEY", description: "Azure OpenAI API key", required: false },
	{ key: "AZURE_OPENAI_ENDPOINT", description: "Azure OpenAI endpoint URL", required: false },
];

function providerTone(provider: string): "neutral" | "accent" | "warn" | "danger" | "good" {
	const tones: Record<string, "neutral" | "accent" | "warn" | "danger" | "good"> = {
		openai: "accent",
		anthropic: "warn",
		google: "neutral",
		azure: "neutral",
		bedrock: "neutral",
	};
	return tones[provider] ?? "neutral";
}

function formatNumber(n: number): string {
	if (n >= 1_000_000) return (n / 1_000_000).toFixed(1) + "M";
	if (n >= 1_000) return (n / 1_000).toFixed(1) + "K";
	return n.toString();
}

function formatTime(ts: number): string {
	return new Date(ts).toLocaleString();
}

export default App;