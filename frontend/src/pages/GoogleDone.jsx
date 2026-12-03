import { useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useAuth } from "../context/AuthContext.jsx";
import { takeClient, takeFromHash, GOOGLE_MESSAGES } from "../lib/googleSignIn.js";

/**
 * Where Google sends the browser after a successful sign-in (round 119): trade the one-time ticket
 * (in the #fragment) for a session, then open the workspace. Anything wrong ends on a plain message
 * with the way back to the sign-in page.
 */
export default function GoogleDone() {
  const { signInWithGoogle } = useAuth();
  const navigate = useNavigate();
  const [problem, setProblem] = useState(null);
  const once = useRef(false);

  useEffect(() => {
    if (once.current) return;
    once.current = true;
    const ticket = takeFromHash("ticket");
    const client = takeClient();
    if (!ticket || !client) { setProblem(GOOGLE_MESSAGES.EXPIRED); return; }
    signInWithGoogle(ticket, client)
      .then(() => navigate("/", { replace: true }))
      .catch((e) => setProblem(e?.message || GOOGLE_MESSAGES.FAILED));
  }, [signInWithGoogle, navigate]);

  return (
    <main className="grid min-h-dvh place-items-center bg-[#f5f7fb] px-5">
      <div className="w-full max-w-[400px] rounded-2xl border border-slate-200 bg-white p-7 text-center shadow-sm">
        {problem ? (
          <>
            <h1 className="font-display text-lg font-bold text-slate-900">Google sign-in did not finish</h1>
            <p className="mt-2 text-[13.5px] leading-6 text-slate-600" role="alert">{problem}</p>
            <Link to="/login" replace className="btn btn--primary mt-5 inline-flex">Back to sign-in</Link>
          </>
        ) : (
          <p className="text-[13.5px] text-slate-600" role="status">Signing you in…</p>
        )}
      </div>
    </main>
  );
}
