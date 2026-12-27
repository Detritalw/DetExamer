import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { FocusContext } from "../focus";
import { BloraWorkStatus } from "./BloraLoader";
import { Link, NavLink, useLocation, useNavigate } from "react-router-dom";
import { api, formatTime, type ConnectionInfo, type NotificationItem, type User } from "../api";
import type { useTheme } from "../theme";
import {
  IconAnalysis,
  IconArrowLeft,
  IconBell,
  IconHome,
  IconLibrary,
  IconLogout,
  IconMore,
  IconNotebook,
  IconPractice,
  IconEssay,
} from "../icons";
import { BloraMark } from "./BloraAvatar";
import { Wallpaper } from "./Wallpaper";

const NAV = [
  { to: "/", label: "今日", icon: IconHome },
  { to: "/practice", label: "做题", icon: IconPractice },
  { to: "/library", label: "试卷库", icon: IconLibrary },
  { to: "/mistakes", label: "错题本", icon: IconNotebook },
  { to: "/essays", label: "作文", icon: IconEssay },
];

const SECONDARY_NAV = [
  { to: "/agent", label: "Blora Agent", icon: BloraMark },
  { to: "/analysis", label: "学情分析", icon: IconAnalysis },
];

/** Mobile bottom tab bar: 4 primary destinations + 「更多」 (browse) mirroring iOS UITabBar. */
const MOBILE_TABS: Array<{
  to: string;
  label: string;
  icon: typeof IconHome;
  match: (path: string) => boolean;
}> = [
  { to: "/", label: "今日", icon: IconHome, match: (p) => p === "/" },
  { to: "/practice", label: "做题", icon: IconPractice, match: (p) => p.startsWith("/practice") },
  { to: "/library", label: "试卷库", icon: IconLibrary, match: (p) => p.startsWith("/library") },
  { to: "/mistakes", label: "错题本", icon: IconNotebook, match: (p) => p.startsWith("/mistakes") },
  {
    to: "/more",
    label: "更多",
    icon: IconMore,
    match: (p) => !["/", "/library", "/practice", "/mistakes"].some((base) => (base === "/" ? p === "/" : p.startsWith(base))),
  },
];

function mobilePageMeta(pathname: string): { title: string; back?: { to: string; label: string } } {
  if (pathname.startsWith("/library/")) return { title: "试卷详情", back: { to: "/library", label: "试卷库" } };
  if (pathname.startsWith("/library")) return { title: "试卷库" };
  if (pathname.startsWith("/practice")) return { title: "做题" };
  if (pathname.startsWith("/mistakes")) return { title: "错题本" };
  if (pathname === "/essays") return { title: "作文批改", back: { to: "/more", label: "更多" } };
  if (pathname.startsWith("/essays")) return { title: "作文批改", back: { to: "/essays", label: "作文" } };
  if (pathname.startsWith("/agent")) return { title: "Blora Agent", back: { to: "/more", label: "更多" } };
  if (pathname.startsWith("/analysis")) return { title: "学情", back: { to: "/more", label: "更多" } };
  if (pathname.startsWith("/notifications")) return { title: "通知", back: { to: "/more", label: "更多" } };
  if (pathname.startsWith("/settings")) return { title: "设置", back: { to: "/more", label: "更多" } };
  if (pathname.startsWith("/more")) return { title: "更多" };
  return { title: "今日" };
}

function UserAvatar({ user }: { user: User }) {
  const [failed, setFailed] = useState(false);
  if (user.avatarUrl && !failed) {
    return (
      <img
        className="avatar avatar-img"
        src={user.avatarUrl}
        alt=""
        referrerPolicy="no-referrer"
        onError={() => setFailed(true)}
      />
    );
  }
  return <div className="avatar">{(user.displayName || user.username).slice(0, 1).toUpperCase()}</div>;
}

export function Shell({
  user,
  crewrouter,
  onLogout,
  theme,
  onRefresh,
  children,
}: {
  user: User;
  crewrouter: ConnectionInfo | null;
  onLogout: () => void;
  theme: ReturnType<typeof useTheme>;
  onRefresh: () => void;
  children: ReactNode;
}) {
  const [focus, setFocus] = useState(false);
  const [focusExiting, setFocusExiting] = useState(false);
  const [shellReturning, setShellReturning] = useState(false);
  const leaveTimersRef = useRef<number[]>([]);
  const [focusEntering, setFocusEntering] = useState(false);
  const focusTimerRef = useRef<number | null>(null);
  const [unread, setUnread] = useState(0);
  const [notifOpen, setNotifOpen] = useState(false);
  const [accountOpen, setAccountOpen] = useState(false);
  const [items, setItems] = useState<NotificationItem[]>([]);
  const navigate = useNavigate();
  const location = useLocation();
  const popRef = useRef<HTMLDivElement>(null);
  const mobilePopRef = useRef<HTMLDivElement>(null);
  const paperRef = useRef<HTMLDivElement>(null);

  const activeNavIndex = NAV.findIndex((n) => (n.to === "/" ? location.pathname === "/" : location.pathname.startsWith(n.to)));
  const activeIndex = Math.max(0, activeNavIndex);
  const currentNav = activeNavIndex >= 0 ? NAV[activeNavIndex] : null;
  const mobileMeta = mobilePageMeta(location.pathname);
  const mobileTabIndex = Math.max(0, MOBILE_TABS.findIndex((t) => t.match(location.pathname)));
  const connected = Boolean(crewrouter?.connected && crewrouter.status === "active");

  const focusTokensRef = useRef(new Set<string>());

  const setFocusMode = useCallback((on: boolean, token?: string) => {
    const t = token ?? "default";
    if (on) {
      focusTokensRef.current.add(t);
      setFocus((wasFocus) => {
        if (!wasFocus) setFocusEntering(true);
        return true;
      });
      setFocusExiting(false);
    } else {
      focusTokensRef.current.delete(t);
      if (focusTokensRef.current.size > 0) return;
      // Brief grace window lets overlapping owners (StartBySpec -> PracticeRunner) hand off without flicker.
      if (focusTimerRef.current !== null) return;
      focusTimerRef.current = window.setTimeout(() => {
        focusTimerRef.current = null;
        if (focusTokensRef.current.size > 0) return;
        setFocus(false);
        setFocusExiting(false);
        setFocusEntering(false);
        setShellReturning(true);
      }, 60);
    }
  }, []);

  useEffect(() => {
    return () => {
      if (focusTimerRef.current !== null) window.clearTimeout(focusTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!focusEntering) return;
    const t = window.setTimeout(() => setFocusEntering(false), 620);
    return () => window.clearTimeout(t);
  }, [focusEntering]);

  useEffect(() => {
    if (!shellReturning) return;
    const t = window.setTimeout(() => setShellReturning(false), 520);
    return () => window.clearTimeout(t);
  }, [shellReturning]);

  // Pull the unread count once so mobile badges are meaningful before opening the popover.
  useEffect(() => {
    api<{ items: NotificationItem[]; unread: number }>("/api/notifications")
      .then((r) => {
        setUnread(r.unread);
        setItems(r.items);
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    function onClick(e: MouseEvent) {
      const target = e.target as Node;
      const inDesktop = popRef.current?.contains(target);
      const inMobile = mobilePopRef.current?.contains(target);
      if (!inDesktop && !inMobile) {
        setNotifOpen(false);
        setAccountOpen(false);
      }
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") {
        setNotifOpen(false);
        setAccountOpen(false);
      }
    }
    document.addEventListener("mousedown", onClick);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onClick);
      document.removeEventListener("keydown", onKey);
    };
  }, []);

  useEffect(() => {
    setNotifOpen(false);
    setAccountOpen(false);
  }, [location.pathname]);

  // Mobile chrome: follow scroll direction (topbar blur appears once content scrolls under it;
  // the floating tab bar minimizes on scroll down and expands on scroll up, like iOS 26).
  useEffect(() => {
    const el = paperRef.current;
    if (!el) return;
    let last = el.scrollTop;
    let ticking = false;
    const root = document.documentElement;
    const onScroll = () => {
      if (ticking) return;
      ticking = true;
      window.requestAnimationFrame(() => {
        ticking = false;
        const y = el.scrollTop;
        root.dataset.mobileScrolled = y > 8 ? "true" : "false";
        if (y <= 8) {
          root.dataset.mobileTabbar = "";
        } else if (y > last + 6) {
          root.dataset.mobileTabbar = "minimized";
        } else if (y < last - 6) {
          root.dataset.mobileTabbar = "";
        }
        last = y;
      });
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => el.removeEventListener("scroll", onScroll);
  }, []);

  // Reset scroll on navigation (also resets the mobile chrome state).
  useEffect(() => {
    const el = paperRef.current;
    if (el) el.scrollTop = 0;
    const root = document.documentElement;
    root.dataset.mobileScrolled = "false";
    root.dataset.mobileTabbar = "";
  }, [location.pathname]);

  // Clean up mobile chrome state when leaving the shell.
  useEffect(() => {
    const root = document.documentElement;
    return () => {
      delete root.dataset.mobileScrolled;
      delete root.dataset.mobileTabbar;
    };
  }, []);

  async function openNotif(id: string, link: string | null) {
    try {
      const r = await api<{ unread: number }>("/api/notifications/read", {
        method: "POST",
        body: JSON.stringify({ ids: [id] }),
      });
      setUnread(r.unread);
      setItems((prev) => prev.map((n) => (n.id === id ? { ...n, read_at: new Date().toISOString() } : n)));
    } catch {
      // ignore
    }
    setNotifOpen(false);
    if (link) navigate(link);
  }

  const toggleNotif = () => {
    setNotifOpen((o) => !o);
    setAccountOpen(false);
    api<{ items: NotificationItem[]; unread: number }>("/api/notifications")
      .then((r) => {
        setItems(r.items);
        setUnread(r.unread);
      })
      .catch(() => {});
  };

  const toggleAccount = () => {
    setAccountOpen((o) => !o);
    setNotifOpen(false);
  };

  const leaveFocus = useCallback((done: () => void) => {
    leaveTimersRef.current.forEach((t) => window.clearTimeout(t));
    leaveTimersRef.current = [];
    setFocusExiting(true);
    const t1 = window.setTimeout(() => {
      // Release the current view's focus ownership immediately so useFocusMode cleanup is idempotent.
      focusTokensRef.current.clear();
      setFocus(false);
      setFocusExiting(false);
      setShellReturning(true);
      done();
    }, 290);
    leaveTimersRef.current.push(t1);
  }, []);

  useEffect(() => {
    return () => {
      leaveTimersRef.current.forEach((t) => window.clearTimeout(t));
    };
  }, []);

  const focusApi = { setFocus: setFocusMode, focus, isTransitioning: focusExiting || focusEntering, leaveFocus };
  const shellClass = [
    "shell",
    focus ? "is-focus-mode" : "",
    focus && focusEntering ? "focus-shell-enter" : "",
    !focus && shellReturning ? "shell-return-anim" : "",
  ].filter(Boolean).join(" ");

  const notifPopover = notifOpen ? (
    <div className="notif-pop">
      <div className="row between" style={{ padding: "6px 8px 8px" }}>
        <strong style={{ fontSize: 13 }}>通知</strong>
        <button
          className="btn ghost"
          style={{ height: 26, fontSize: 12 }}
          onClick={async () => {
            const r = await api<{ unread: number }>("/api/notifications/read", {
              method: "POST",
              body: JSON.stringify({ ids: "all" }),
            });
            setUnread(r.unread);
            setItems((prev) => prev.map((n) => ({ ...n, read_at: n.read_at ?? new Date().toISOString() })));
          }}
        >
          全部已读
        </button>
      </div>
      {items.length === 0 && (
        <div className="muted small" style={{ padding: "16px 10px", textAlign: "center" }}>
          还没有通知
        </div>
      )}
      {items.slice(0, 20).map((n) => (
        <div
          key={n.id}
          className={`notif-item ${n.read_at ? "read" : "unread"}`}
          onClick={() => openNotif(n.id, n.link)}
        >
          <span className="ndot" />
          <div>
            <div className="ntitle">{n.title}</div>
            {n.body && <div className="nbody">{n.body}</div>}
            <div className="ntime">{formatTime(n.created_at)}</div>
          </div>
        </div>
      ))}
    </div>
  ) : null;

  const accountPopover = accountOpen ? (
    <div className="account-pop">
      <div className="account-head">
        <div className="avatar">{(user.displayName || user.username).slice(0, 1).toUpperCase()}</div>
        <div style={{ minWidth: 0 }}>
          <div style={{ fontWeight: 650, fontSize: 13.5, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{user.displayName}</div>
          <div className="small muted">@{user.username}</div>
        </div>
      </div>
      <button className="account-item" onClick={() => { setAccountOpen(false); navigate("/settings"); }}>
        设置
      </button>
      <button className="account-item account-danger" onClick={() => { setAccountOpen(false); onLogout(); }}>
        <IconLogout width={16} height={16} />
        退出登录
      </button>
    </div>
  ) : null;

  return (
    <FocusContext.Provider value={focusApi}>
      <Wallpaper />
      <div className={shellClass}>
        <header className="topbar">
          <div className="topbar-capsule topbar-left">
            <div className="brand">
              <span className="brand-dot" />
              DetExam
            </div>
            {currentNav && (
              <>
                <span className="topbar-sep" />
                <span className="topbar-page">{currentNav.label}</span>
              </>
            )}
          </div>
          <div className="topbar-spacer" />
          <div className="topbar-capsule topbar-right" ref={popRef}>
            <button className={`conn-btn ${connected ? "ok" : "warn"}`} onClick={() => navigate("/settings")} title="CrewRouter 连接设置">
              <span className="dot" />
              <span className="conn-label">{connected ? "CrewRouter 已连接" : "连接 CrewRouter"}</span>
            </button>
            <span className="topbar-sep" />
            <button className="icon-btn" title="通知" onClick={toggleNotif}>
              <IconBell />
              {unread > 0 && <span className="badge">{unread > 99 ? "99+" : unread}</span>}
            </button>
            <button
              className="avatar-btn"
              title={`${user.displayName}（${user.username}）`}
              onClick={toggleAccount}
            >
              <UserAvatar user={user} />
            </button>

            {notifPopover}
            {accountPopover}
          </div>
        </header>

        {/* Mobile navigation bar (iOS-style): back / centered title / bell + avatar */}
        <header className={`mobile-topbar${mobileMeta.back ? " has-back" : ""}`}>
          <div className="mobile-topbar-left">
            {mobileMeta.back && (
              <button
                className="mobile-topbar-btn"
                onClick={() => navigate(mobileMeta.back!.to)}
                aria-label={`返回${mobileMeta.back.label}`}
              >
                <IconArrowLeft width={20} height={20} />
              </button>
            )}
          </div>
          <div className="mobile-topbar-title">{mobileMeta.title}</div>
          <div className="mobile-topbar-right" ref={mobilePopRef}>
            <button className="mobile-topbar-btn" title="通知" aria-label="通知" onClick={toggleNotif}>
              <IconBell width={19} height={19} />
              {unread > 0 && <span className="badge">{unread > 99 ? "99+" : unread}</span>}
            </button>
            <button
              className="mobile-topbar-btn mobile-topbar-avatar"
              title={`${user.displayName}（${user.username}）`}
              aria-label="账号"
              onClick={toggleAccount}
            >
              <UserAvatar user={user} />
            </button>
            {notifPopover}
            {accountPopover}
          </div>
        </header>

        <div className="body-grid">
          <aside className="sidebar glass">
            <nav className="sidebar-nav">
              <div className="nav-water" style={{ transform: `translateY(${activeIndex * 42}px)`, opacity: activeNavIndex >= 0 ? 1 : 0 }} />
              {NAV.map((n) => (
                <NavLink key={n.to} to={n.to} end={n.to === "/"} className={({ isActive }) => `nav-item ${isActive ? "active" : ""}`}>
                  <n.icon />
                  {n.label}
                </NavLink>
              ))}
            </nav>
            <div className="sidebar-sub">
              {SECONDARY_NAV.map((n) => (
                <NavLink key={n.to} to={n.to} className={({ isActive }) => `sidebar-sub-link ${isActive ? "active" : ""}`}>
                  <n.icon width={16} height={16} />
                  {n.label}
                </NavLink>
              ))}
            </div>
            <div className="sidebar-foot">数据保存在本机</div>
          </aside>
          <main className="main">
            <div ref={paperRef} className={focusExiting ? "paper focus-content-out" : "paper"}>{children}</div>
          </main>
        </div>

        {/* Mobile floating glass tab bar */}
        <nav className="mobile-tabbar" aria-label="主导航">
          <div className="mobile-tabbar-list" style={{ "--tab-index": mobileTabIndex } as CSSProperties}>
            <span className="mobile-tabbar-indicator" aria-hidden="true" />
            <span className="mobile-tabbar-rim" aria-hidden="true" />
            {MOBILE_TABS.map((t) => {
              const active = t.to === "/more"
                ? mobileTabIndex === MOBILE_TABS.length - 1
                : t.match(location.pathname);
              return (
                <Link
                  key={t.to}
                  to={t.to}
                  className={`mobile-tab ${active ? "is-active" : ""}`}
                  aria-current={active ? "page" : undefined}
                >
                  <span className="mobile-tab-icon">
                    <t.icon width={22} height={22} />
                    {t.to === "/more" && unread > 0 && <span className="mobile-tab-dot" />}
                  </span>
                  <span className="mobile-tab-label">{t.label}</span>
                </Link>
              );
            })}
          </div>
        </nav>
      </div>
    </FocusContext.Provider>
  );
}
