import { useEffect, useRef, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { Mic, Flame, LogOut, LogIn, User, Menu, X, Check, Contrast } from "lucide-react";
import { motion } from "framer-motion";
import { useAuth } from "../context/AuthContext";
import AuthModal from "./AuthModal";
import { Button, ButtonLink } from "./ui/Button";
import { glassClasses } from "./ui/GlassPanel";
import { MenuSheet, menuItemClasses } from "./ui/Menu";
import { Pill } from "./ui/Pill";
import { cx, focusRing } from "./ui/cx";
import { useDisplayPrefs } from "../lib/displayPrefs";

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

/** Reduce motion / reduce transparency switches (state shown in text). */
function DisplayOptions() {
  const [prefs, setPrefs] = useDisplayPrefs();
  const rows: { key: "reduceMotion" | "reduceTransparency"; label: string; hint: string }[] = [
    { key: "reduceMotion", label: "Reduce motion", hint: "Fewer animations" },
    { key: "reduceTransparency", label: "Reduce transparency", hint: "Solid panels instead of glass" },
  ];
  return (
    <ul className="flex flex-col gap-1">
      {rows.map((r) => {
        const on = prefs[r.key];
        return (
          <li key={r.key}>
            <button
              type="button"
              role="switch"
              aria-checked={on}
              onClick={() => setPrefs({ [r.key]: !on })}
              className={menuItemClasses(false)}
            >
              <span className="flex flex-col">
                <span className="text-sm text-white">{r.label}</span>
                <span className="text-caption text-soft-gray/60">{r.hint}</span>
              </span>
              <Pill tone={on ? "selected" : "neutral"} icon={on ? <Check className="w-3 h-3" aria-hidden="true" /> : null}>
                {on ? "On" : "Off"}
              </Pill>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

export default function Navbar() {
  const location = useLocation();
  const isHome = location.pathname === "/";
  const { user, isLocal, streak, signOut } = useAuth();
  const [authOpen, setAuthOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [displayOpen, setDisplayOpen] = useState(false);
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const displayButtonRef = useRef<HTMLButtonElement>(null);

  const isActiveLink = (href: string) =>
    location.pathname === href ||
    (href !== "/dashboard" && location.pathname.startsWith(href));

  // Close the sheets whenever the route changes.
  useEffect(() => {
    setMenuOpen(false);
    setDisplayOpen(false);
  }, [location.pathname]);

  const displayName = user
    ? isLocal
      ? (user as any).displayName || "Demo User"
      : (user as any).user_metadata?.display_name || (user as any).email?.split("@")[0] || "User"
    : null;

  return (
    <>
      <nav aria-label="Main" className="fixed top-0 left-0 right-0 z-50 flex justify-center pt-4 px-4">
        <motion.div
          initial={{ y: -20, opacity: 0 }}
          animate={{ y: 0, opacity: 1 }}
          transition={{ duration: 0.5, ease: [0.22, 1, 0.36, 1] }}
          className={cx(
            glassClasses("regular", "pill", true),
            "px-5 py-2.5 flex items-center gap-4 md:gap-8 max-w-[800px] w-full shadow-float"
          )}
        >
          {/* Logo */}
          <Link
            to="/"
            className={cx("flex items-center gap-2 font-display text-xl font-bold tracking-tight text-white group rounded-control", focusRing)}
          >
            <div className="relative">
              <Mic className="w-5 h-5 text-electric-violet group-hover:text-neon-purple transition-colors duration-300" aria-hidden="true" />
              <div className="absolute -inset-2 rounded-full bg-neon-purple/0 group-hover:bg-neon-purple/10 transition-all duration-500 blur-md" />
            </div>
            <span className="group-hover:text-glow-strong transition-all duration-500">BOLO</span>
          </Link>

          {/* Nav links */}
          {isHome ? (
            <div className="hidden md:flex items-center gap-5 text-sm text-soft-gray">
              {navLinks.map((link) => (
                <a
                  key={link.label}
                  href={link.href}
                  className={cx("hover:text-white transition-colors duration-200 rounded", focusRing)}
                >
                  {link.label}
                </a>
              ))}
            </div>
          ) : (
            <div className="hidden md:flex items-center gap-1 text-sm text-soft-gray bg-white/[0.03] rounded-control p-0.5">
              {appLinks.map((link) => {
                const isActive = isActiveLink(link.href);
                return (
                  <Link
                    key={link.label}
                    to={link.href}
                    aria-current={isActive ? "page" : undefined}
                    className={cx(
                      "px-3 py-1.5 rounded-control transition-all duration-200",
                      focusRing,
                      isActive
                        ? "bg-primary/20 text-white font-semibold underline decoration-2 underline-offset-4"
                        : "text-soft-gray/60 hover:text-white"
                    )}
                  >
                    {link.label}
                  </Link>
                );
              })}
            </div>
          )}

          <div className="flex-1" />

          {/* Display options (desktop; on phones they live in the menu) */}
          <div className="relative hidden md:block">
            <Button
              ref={displayButtonRef}
              variant="ghost"
              size="icon"
              onClick={() => setDisplayOpen((o) => !o)}
              aria-expanded={displayOpen}
              aria-controls="display-options"
              aria-label="Display options"
              title="Display options"
              className="-my-1"
            >
              <Contrast className="w-4 h-4" aria-hidden="true" />
            </Button>
            <MenuSheet
              id="display-options"
              label="Display options"
              open={displayOpen}
              onClose={() => setDisplayOpen(false)}
              triggerRef={displayButtonRef}
              className="absolute right-0 top-full mt-3 w-72"
            >
              <DisplayOptions />
            </MenuSheet>
          </div>

          {/* Phone menu button (the inline links are hidden below md) */}
          <Button
            ref={menuButtonRef}
            variant="glass"
            size="sm"
            onClick={() => setMenuOpen((o) => !o)}
            aria-expanded={menuOpen}
            aria-controls="phone-nav-menu"
            aria-label={menuOpen ? "Close menu" : "Open menu"}
            className="md:hidden -my-1"
          >
            {menuOpen ? <X className="w-4 h-4" aria-hidden="true" /> : <Menu className="w-4 h-4" aria-hidden="true" />}
            <span>Menu</span>
          </Button>

          {/* Auth area */}
          <div className="flex items-center gap-2">
            {user ? (
              <>
                {streak > 0 && (
                  <div
                    className="hidden sm:flex items-center gap-1 text-xs text-amber-400/80 bg-amber-400/10 px-2 py-1 rounded-control"
                    aria-label={`${streak} day streak`}
                  >
                    <Flame className="w-3 h-3" aria-hidden="true" />
                    <span>{streak}</span>
                  </div>
                )}

                <div className="flex items-center gap-2 text-xs text-soft-gray/60">
                  <div className="w-6 h-6 rounded-full bg-gradient-to-br from-neon-purple to-vibrant-indigo flex items-center justify-center">
                    <User className="w-3 h-3 text-white" aria-hidden="true" />
                  </div>
                  <span className="hidden sm:inline max-w-[80px] truncate">{displayName}</span>
                </div>

                <Button
                  variant="ghost"
                  size="icon"
                  onClick={signOut}
                  aria-label="Sign out"
                  title="Sign out"
                  className="max-md:hidden -my-1 text-soft-gray/40"
                >
                  <LogOut className="w-3.5 h-3.5" aria-hidden="true" />
                </Button>
              </>
            ) : (
              <>
                <Button variant="ghost" size="sm" onClick={() => setAuthOpen(true)} className="max-sm:hidden">
                  Log In
                </Button>
                {isHome ? (
                  <Button size="md" onClick={() => setAuthOpen(true)}>
                    Get Started
                  </Button>
                ) : (
                  <ButtonLink to="/dashboard" size="md">
                    Dashboard
                  </ButtonLink>
                )}
              </>
            )}
          </div>
        </motion.div>

        <MenuSheet
          id="phone-nav-menu"
          label="Menu"
          open={menuOpen}
          onClose={() => setMenuOpen(false)}
          triggerRef={menuButtonRef}
          className="md:hidden absolute top-full left-4 right-4 mt-2"
        >
          <ul className="flex flex-col gap-1">
            {(isHome ? navLinks : appLinks).map((link) => {
              const isActive = !isHome && isActiveLink(link.href);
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
                    <a href={link.href} className={menuItemClasses(false)} onClick={() => setMenuOpen(false)}>
                      {inner}
                    </a>
                  ) : (
                    <Link to={link.href} aria-current={isActive ? "page" : undefined} className={menuItemClasses(isActive)}>
                      {inner}
                    </Link>
                  )}
                </li>
              );
            })}
          </ul>

          <div className="my-2 border-t border-white/[0.06]" role="presentation" />
          <p className="px-4 pt-1 pb-1 text-caption uppercase tracking-wider text-soft-gray/60">Display</p>
          <DisplayOptions />

          <div className="my-2 border-t border-white/[0.06]" role="presentation" />
          {user ? (
            <button
              type="button"
              className={menuItemClasses(false)}
              onClick={() => {
                setMenuOpen(false);
                signOut();
              }}
            >
              <span>Sign out</span>
              <LogOut className="w-4 h-4" aria-hidden="true" />
            </button>
          ) : (
            <button
              type="button"
              className={menuItemClasses(false)}
              onClick={() => {
                setMenuOpen(false);
                setAuthOpen(true);
              }}
            >
              <span>Log in</span>
              <LogIn className="w-4 h-4" aria-hidden="true" />
            </button>
          )}
        </MenuSheet>
      </nav>

      <AuthModal open={authOpen} onClose={() => setAuthOpen(false)} allowDemo />
    </>
  );
}
