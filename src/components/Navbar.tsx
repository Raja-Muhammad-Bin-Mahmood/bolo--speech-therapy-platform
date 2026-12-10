import { useEffect, useRef, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { Mic, Flame, LogOut, User, Menu, X, Check } from "lucide-react";
import { motion } from "framer-motion";
import { useAuth } from "../context/AuthContext";
import AuthModal from "./AuthModal";

const navLinks = [
  { label: "Features", href: "#features" },
  { label: "Resources", href: "#resources" },
  { label: "About", href: "#about" },
];

const appLinks = [
  { label: "Dashboard", href: "/dashboard" },
  { label: "Practice", href: "/session" },
  { label: "Analysis", href: "/analysis" },
];

export default function Navbar() {
  const location = useLocation();
  const isHome = location.pathname === "/";
  const { user, isLocal, streak, signOut } = useAuth();
  const [authOpen, setAuthOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const isActiveLink = (href: string) =>
    location.pathname === href ||
    (href !== "/dashboard" && location.pathname.startsWith(href));

  // Close the phone menu whenever the route changes.
  useEffect(() => {
    setMenuOpen(false);
  }, [location.pathname]);

  // Phone menu: focus the first link on open, Escape closes and returns focus
  // to the button, a click outside closes it.
  useEffect(() => {
    if (!menuOpen) return;
    menuRef.current?.querySelector<HTMLElement>("a")?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setMenuOpen(false);
        menuButtonRef.current?.focus();
      }
    };
    const onPointer = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!menuRef.current?.contains(t) && !menuButtonRef.current?.contains(t)) {
        setMenuOpen(false);
      }
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onPointer);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onPointer);
    };
  }, [menuOpen]);

  const focusRing =
    "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white focus-visible:ring-offset-2 focus-visible:ring-offset-deep-space";

  const displayName = user
    ? isLocal
      ? (user as any).displayName || "Demo User"
      : (user as any).user_metadata?.display_name || (user as any).email?.split("@")[0] || "User"
    : null;

  return (
    <>
      <nav className="fixed top-0 left-0 right-0 z-50 flex justify-center pt-4 px-4">
        <motion.div
          initial={{ y: -20, opacity: 0 }}
          animate={{ y: 0, opacity: 1 }}
          transition={{ duration: 0.5, ease: [0.22, 1, 0.36, 1] }}
          className="glass rounded-full px-5 py-2.5 flex items-center gap-4 md:gap-8 max-w-[800px] w-full shadow-[0_8px_32px_rgba(0,0,0,0.4)] border border-white/[0.08]"
        >
          {/* Logo */}
          <Link
            to="/"
            className="flex items-center gap-2 font-display text-xl font-bold tracking-tight text-white group"
          >
            <div className="relative">
              <Mic className="w-5 h-5 text-electric-violet group-hover:text-neon-purple transition-colors duration-300" />
              <div className="absolute -inset-2 rounded-full bg-neon-purple/0 group-hover:bg-neon-purple/10 transition-all duration-500 blur-md" />
            </div>
            <span className="group-hover:text-glow-strong transition-all duration-500">
              BOLO
            </span>
          </Link>

          {/* Nav links */}
          {isHome ? (
            <div className="hidden md:flex items-center gap-5 text-sm text-soft-gray">
              {navLinks.map((link) => (
                <a
                  key={link.label}
                  href={link.href}
                  className={`hover:text-white transition-colors duration-200 rounded ${focusRing}`}
                >
                  {link.label}
                </a>
              ))}
            </div>
          ) : (
            <div className="hidden md:flex items-center gap-1 text-sm text-soft-gray bg-white/[0.03] rounded-full p-0.5">
              {appLinks.map((link) => {
                const isActive = isActiveLink(link.href);
                return (
                  <Link
                    key={link.label}
                    to={link.href}
                    aria-current={isActive ? "page" : undefined}
                    className={`px-3 py-1.5 rounded-full transition-all duration-200 ${focusRing} ${
                      isActive
                        ? "bg-primary/20 text-white font-semibold underline decoration-2 underline-offset-4"
                        : "text-soft-gray/60 hover:text-white"
                    }`}
                  >
                    {link.label}
                  </Link>
                );
              })}
            </div>
          )}

          {/* Spacer */}
          <div className="flex-1" />

          {/* Phone menu button (the inline links are hidden below md) */}
          <button
            ref={menuButtonRef}
            type="button"
            onClick={() => setMenuOpen((o) => !o)}
            aria-expanded={menuOpen}
            aria-controls="phone-nav-menu"
            aria-label={menuOpen ? "Close menu" : "Open menu"}
            className={`md:hidden -my-1 flex items-center gap-1.5 rounded-full px-3 py-2 text-sm text-white bg-white/[0.06] border border-white/[0.12] hover:bg-white/[0.12] transition-colors cursor-pointer ${focusRing}`}
          >
            {menuOpen ? <X className="w-4 h-4" aria-hidden="true" /> : <Menu className="w-4 h-4" aria-hidden="true" />}
            <span>Menu</span>
          </button>

          {/* Auth area */}
          <div className="flex items-center gap-2">
            {user ? (
              <>
                {/* Streak badge */}
                {streak > 0 && (
                  <div className="hidden sm:flex items-center gap-1 text-xs text-amber-400/80 bg-amber-400/10 px-2 py-1 rounded-full">
                    <Flame className="w-3 h-3" />
                    <span>{streak}</span>
                  </div>
                )}

                {/* User avatar */}
                <div className="flex items-center gap-2 text-xs text-soft-gray/60">
                  <div className="w-6 h-6 rounded-full bg-gradient-to-br from-neon-purple to-vibrant-indigo flex items-center justify-center">
                    <User className="w-3 h-3 text-white" />
                  </div>
                  <span className="hidden sm:inline max-w-[80px] truncate">{displayName}</span>
                </div>

                <button
                  onClick={signOut}
                  className="p-1.5 text-soft-gray/40 hover:text-white transition-colors cursor-pointer"
                  title="Sign out"
                >
                  <LogOut className="w-3.5 h-3.5" />
                </button>
              </>
            ) : (
              <>
                <button
                  onClick={() => setAuthOpen(true)}
                  className="hidden sm:block text-sm text-soft-gray hover:text-white px-3 py-1.5 transition-colors duration-200 cursor-pointer"
                >
                  Log In
                </button>
                {isHome ? (
                  <button
                    onClick={() => setAuthOpen(true)}
                    className="text-sm font-medium bg-primary hover:bg-primary-hover text-white px-4 py-1.5 rounded-full transition-all duration-200 active:scale-[0.97] neon-glow-sm cursor-pointer"
                  >
                    Get Started
                  </button>
                ) : (
                  <Link
                    to="/dashboard"
                    className="text-sm font-medium bg-primary hover:bg-primary-hover text-white px-4 py-1.5 rounded-full transition-all duration-200 active:scale-[0.97] neon-glow-sm"
                  >
                    Dashboard
                  </Link>
                )}
              </>
            )}
          </div>
        </motion.div>

        {menuOpen && (
          <div
            ref={menuRef}
            id="phone-nav-menu"
            className="md:hidden absolute top-full left-4 right-4 mt-2 glass-strong rounded-2xl border border-white/[0.12] bg-deep-space/95 p-2 shadow-[0_8px_32px_rgba(0,0,0,0.5)]"
          >
            <ul className="flex flex-col gap-1">
              {(isHome ? navLinks : appLinks).map((link) => {
                const isActive = !isHome && isActiveLink(link.href);
                const cls = `flex items-center justify-between gap-3 rounded-xl px-4 py-3 text-base transition-colors ${focusRing} ${
                  isActive
                    ? "bg-primary/25 text-white font-semibold border-l-4 border-white"
                    : "text-soft-gray hover:text-white hover:bg-white/[0.06] border-l-4 border-transparent"
                }`;
                const inner = (
                  <>
                    <span>{link.label}</span>
                    {isActive && (
                      <span className="flex items-center gap-1 text-xs font-normal text-white/80">
                        <Check className="w-4 h-4" aria-hidden="true" />
                        current page
                      </span>
                    )}
                  </>
                );
                return (
                  <li key={link.label}>
                    {isHome ? (
                      <a href={link.href} className={cls} onClick={() => setMenuOpen(false)}>
                        {inner}
                      </a>
                    ) : (
                      <Link to={link.href} aria-current={isActive ? "page" : undefined} className={cls}>
                        {inner}
                      </Link>
                    )}
                  </li>
                );
              })}
            </ul>
          </div>
        )}
      </nav>

      <AuthModal open={authOpen} onClose={() => setAuthOpen(false)} allowDemo />
    </>
  );
}