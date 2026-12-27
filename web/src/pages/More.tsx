import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { api, type ConnectionInfo, type User } from "../api";
import { BloraAvatar } from "../components/BloraAvatar";
import { IconAnalysis, IconBell, IconChevronRight, IconEssay, IconGear, IconLibrary, IconLogout } from "../icons";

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

interface Row {
  key: string;
  label: string;
  hint?: string;
  tile: string;
  icon: React.ReactNode;
  to?: string;
  onClick?: () => void;
  danger?: boolean;
}

/**
 * 「更多」— mobile-only secondary navigation (iOS Settings-style inset grouped list).
 * On desktop the sidebar covers these routes; visiting /more still renders a calm summary.
 */
export function MorePage({
  user,
  crewrouter,
  onLogout,
}: {
  user: User;
  crewrouter: ConnectionInfo | null;
  onLogout: () => void;
}) {
  const navigate = useNavigate();
  const connected = Boolean(crewrouter?.connected && crewrouter.status === "active");
  const [unread, setUnread] = useState(0);

  useEffect(() => {
    api<{ unread: number }>("/api/notifications")
      .then((r) => setUnread(r.unread ?? 0))
      .catch(() => {});
  }, []);

  const groups: Array<{ title: string; rows: Row[] }> = [
    {
      title: "学习",
      rows: [
        {
          key: "agent",
          label: "Blora Agent",
          hint: "AI 学习助手",
          tile: "agent",
          icon: <BloraAvatar size={19} />,
          to: "/agent",
        },
        {
          key: "essay",
          label: "作文批改",
          hint: "高考细则圈画精批",
          tile: "essay",
          icon: <IconEssay width={19} height={19} />,
          to: "/essays",
        },
        {
          key: "analysis",
          label: "学情",
          hint: "掌握度与评估",
          tile: "analysis",
          icon: <IconAnalysis width={19} height={19} />,
          to: "/analysis",
        },
        {
          key: "notifications",
          label: "通知",
          hint: unread > 0 ? `${unread} 条未读` : undefined,
          tile: "bell",
          icon: <IconBell width={19} height={19} />,
          to: "/notifications",
        },
      ],
    },
    {
      title: "管理",
      rows: [
        {
          key: "library",
          label: "试卷库",
          hint: "导入、校对与发布试卷",
          tile: "library",
          icon: <IconLibrary width={19} height={19} />,
          to: "/library",
        },
        {
          key: "settings",
          label: "设置",
          hint: "连接、模型与外观",
          tile: "settings",
          icon: <IconGear width={19} height={19} />,
          to: "/settings",
        },
      ],
    },
  ];

  function go(row: Row) {
    if (row.onClick) row.onClick();
    else if (row.to) navigate(row.to);
  }

  return (
    <div className="more-page">
      <div className="page-head more-head">
        <div>
          <div className="eyebrow">更多</div>
          <h1>更多</h1>
        </div>
      </div>

      <section className="more-profile card">
        <div className="more-profile-main">
          <div className="more-profile-avatar">
            <UserAvatar user={user} />
          </div>
          <div className="more-profile-meta">
            <strong>{user.displayName || user.username}</strong>
            <span className="small muted">@{user.username}</span>
            <span className={`more-conn ${connected ? "ok" : "warn"}`}>
              <i />
              {connected ? "CrewRouter 已连接" : "CrewRouter 未连接"}
            </span>
          </div>
        </div>
        <button className="more-logout" onClick={onLogout} aria-label="退出登录" title="退出登录">
          <IconLogout width={19} height={19} />
        </button>
      </section>

      {groups.map((g) => (
        <section key={g.title} className="more-group">
          <div className="more-group-title">{g.title}</div>
          <div className="more-group-card">
            {g.rows.map((row) => (
              <button key={row.key} className="more-row" onClick={() => go(row)}>
                <span className={`more-row-icon tile-${row.tile}`}>{row.icon}</span>
                <span className="more-row-label">{row.label}</span>
                {row.hint && <span className="more-row-hint">{row.hint}</span>}
                <IconChevronRight width={16} height={16} className="more-row-chevron" />
              </button>
            ))}
          </div>
        </section>
      ))}

      <section className="more-group">
        <div className="more-group-card">
          <button className="more-row more-row-danger" onClick={onLogout}>
            <span className="more-row-icon tile-logout">
              <IconLogout width={19} height={19} />
            </span>
            <span className="more-row-label">退出登录</span>
          </button>
        </div>
      </section>

      <p className="more-foot small muted">DetExam · 数据保存在本机</p>
    </div>
  );
}
