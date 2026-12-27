import { useEffect, useState } from "react";
import { api } from "./api";
import { setNavHandler } from "./nav";
import { rememberChannels, useNodeChanges } from "./nodeNav";
import { AlertsBar } from "./components/AlertsBar";
import { AnalyticsPanel } from "./components/AnalyticsPanel";
import { AutopilotPanel } from "./components/AutopilotPanel";
import { BrandMark } from "./components/BrandMark";
import { ChannelsPanel } from "./components/ChannelsPanel";
import { Footer } from "./components/Footer";
import { LogoutButton } from "./components/LogoutButton";
import { MarketPanel } from "./components/MarketPanel";
import { NodePanelHost } from "./components/NodePanel";
import { Overview } from "./components/Overview";
import { SettingsPanel } from "./components/SettingsPanel";
import { SkeletonPanel } from "./components/Skeleton";
import { TabIcon } from "./components/TabIcon";
import { WalletPanel } from "./components/WalletPanel";
import { usePolledData } from "./usePolledData";
import { useHealthInfo } from "./useAppVersion";
import { nodeErrorHint } from "./statusNotes";
import { draftIsEmpty, draftStore } from "./autopilotForm";

type Tab = "overview" | "channels" | "market" | "wallet" | "analytics" | "autopilot" | "settings";

const TABS: { id: Tab; label: string }[] = [
  { id: "overview", label: "Overview" },
  { id: "channels", label: "Channels" },
  { id: "market", label: "Market" },
  { id: "wallet", label: "Wallet" },
  { id: "analytics", label: "Analytics" },
  { id: "autopilot", label: "Autopilot" },
];

export function App() {
  const node = usePolledData(api.node, 15_000);
  const channels = usePolledData(api.channels, 30_000);
  const price = usePolledData(api.price, 300_000);
  const health = useHealthInfo();
  // Unsaved autopilot settings outlive the tab (autopilotForm.ts): its label
  // says so, wherever the operator is.
  const [apUnsaved, setApUnsaved] = useState(() => !draftIsEmpty(draftStore.get()));
  useEffect(() => draftStore.subscribe((d) => setApUnsaved(!draftIsEmpty(d))), []);
  const version = health?.version ?? "";
  const [tab, setTab] = useState<Tab>("overview");
  // Sub-tab to open when navigating from an Overview tile (e.g. Channels → suggestions).
  const [pendingSub, setPendingSub] = useState<string | undefined>(undefined);
  // Bumped on every requested jump, so the target panel remounts on its sub-tab
  // even when the same link is followed twice.
  const [navSeq, setNavSeq] = useState(0);
  const navigate = (t: string, sub?: string) => {
    setTab(t as Tab);
    setPendingSub(sub);
    setNavSeq((n) => n + 1);
  };
  const subKey = `${pendingSub ?? ""}:${navSeq}`;

  // Let any component request a tab jump (e.g. "go to Autopilot" links).
  useEffect(() => {
    setNavHandler(navigate);
    return () => setNavHandler(null);
  }, []);

  // Who a channel id or alias belongs to, for the node details (nodeNav.ts).
  useEffect(() => {
    if (channels.data) rememberChannels(channels.data);
  }, [channels.data]);

  // A channel opened or closed from a node's details: the list at once.
  useNodeChanges((change) => {
    if (change.channels) channels.refresh();
  });

  const anyError = node.error ?? channels.error;
  const initialLoading = node.loading && !node.data;

  return (
    <div className="app">
      <header className="topbar">
        <span className="brand">
          <BrandMark />
          <span className="brand-name">Lightning Mate</span>
          <span className="brand-sub">Lightning node manager</span>
        </span>
        <nav className="tabs">
          {TABS.map((t) => (
            <button
              key={t.id}
              className={`tab ${tab === t.id ? "active" : ""}`}
              onClick={() => {
                setTab(t.id);
                setPendingSub(undefined);
              }}
            >
              <TabIcon id={t.id} />
              {t.label}
              {t.id === "autopilot" && apUnsaved ? (
                <span className="tab-dot" title="Unsaved settings" aria-label="unsaved settings">
                  •
                </span>
              ) : null}
            </button>
          ))}
        </nav>
        <div className="topbar-right">
          <button
            type="button"
            className={`gear ${tab === "settings" ? "active" : ""}`}
            aria-label="Settings"
            title="Settings"
            aria-pressed={tab === "settings"}
            onClick={() => navigate("settings")}
          >
            <TabIcon id="settings" />
            <span className="gear-word">Settings</span>
          </button>
          <LogoutButton />
          <span
            className={`conn ${node.error ? "down" : node.data ? "up" : "wait"}`}
            title={node.error ? "Disconnected — retrying" : node.data ? "Connected" : "Connecting"}
          >
            <i /> <span className="conn-word">{node.error ? "reconnecting" : node.data ? "connected" : "connecting"}</span>
          </span>
          <button
            className="refresh"
            aria-label="Refresh"
            onClick={() => {
              node.refresh();
              channels.refresh();
            }}
          >
            ↻<span className="refresh-word"> refresh</span>
          </button>
        </div>
      </header>

      {anyError ? (
        <div className="banner error" role="alert">
          LND isn’t answering: {anyError}
          <div className="banner-sub">{nodeErrorHint(health?.platform)}</div>
        </div>
      ) : null}

      {initialLoading ? <div className="loading">Connecting to your node…</div> : null}
      {node.data ? <AlertsBar /> : null}

      <div className="tab-body">
        {tab === "overview" ? (
          node.data ? (
            <Overview node={node.data} channels={channels.data} price={price.data} onNavigate={navigate} />
          ) : (
            <SkeletonPanel rows={6} />
          )
        ) : null}

        {tab === "channels" ? (
          channels.data ? (
            <ChannelsPanel key={subKey} channels={channels.data} initialSub={pendingSub} />
          ) : (
            <SkeletonPanel rows={6} />
          )
        ) : null}

        {/* Keyed by the requested jump: a link to Market → Orders (or
            Autopilot → Selling) from a panel already on that tab must still
            land there — the panels read initialSub only when they mount. */}
        {tab === "market" ? <MarketPanel key={subKey} initialSub={pendingSub} /> : null}
        {tab === "wallet" ? <WalletPanel price={price.data} /> : null}
        {tab === "analytics" ? <AnalyticsPanel key={subKey} initialSub={pendingSub} /> : null}
        {tab === "autopilot" ? <AutopilotPanel key={subKey} initialSub={pendingSub} /> : null}
        {/* Keyed like the others: a link to one of its sections (Amboss,
            Privacy, LSP mode) opens it there, also when Settings is open. */}
        {tab === "settings" ? <SettingsPanel key={subKey} onChange={price.refresh} version={version} initialSection={pendingSub} /> : null}
      </div>

      <Footer version={version} />
      <NodePanelHost />
    </div>
  );
}
