import { SignIn } from "@clerk/react";
import { AccountPublicLinks } from "./AccountPublicLinks";
import { onboardingAccountOrigin, onboardingSiteUrl } from "./onboarding-site-url";

/** Clerk hash route for the built-in password reset step (SignIn routing="hash"). */
export const CLERK_FORGOT_PASSWORD_HASH = "#/forgot-password";

/**
 * Invite-only CosmaBot Beta sign-in: Clerk password reset only.
 * Never mounts SignUp or enables sign-in-or-up / transferable signup.
 * Practice-setup cross-link appears only when VITE_ENROLLMENT_ACCOUNT_ORIGIN is an
 * exact https origin (staging builds). Unset production builds keep no new prompt.
 */
export function BetaSignIn() {
  const configured = import.meta.env.VITE_ENROLLMENT_ACCOUNT_ORIGIN;
  const trimmed = typeof configured === "string" ? configured.trim() : "";
  const showOnboardingLink = trimmed.length > 0 && onboardingAccountOrigin(trimmed) === trimmed;

  return (
    <div className="beta-sign-in" data-testid="beta-sign-in">
      <SignIn routing="hash" withSignUp={false} transferable={false} />
      <AccountPublicLinks />
      <p className="beta-sign-in-help">
        <button
          type="button"
          className="beta-forgot-password"
          onClick={() => {
            window.location.hash = CLERK_FORGOT_PASSWORD_HASH;
          }}
        >
          Forgot password?
        </button>
        {" "}
        Uses Clerk reset for invited accounts only — CosmaBot does not offer open signup.
        {showOnboardingLink && <>
          {" "}
          <a className="beta-onboarding-link" href={onboardingSiteUrl("/onboarding", trimmed)}>Practice account setup</a>
        </>}
      </p>
    </div>
  );
}
