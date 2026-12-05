import admin from "firebase-admin";
import { withAdminAuth, withRateLimit, validateInput } from "@/lib/apiAuth";
import { z } from "zod";

const schema = z.object({
  email: z.string().email(),
});

async function handler(request) {
  const { email } = request.validatedBody;

  try {
    const userRecord = await admin.auth().getUserByEmail(email);

    // Disable the account and revoke refresh tokens so existing sessions cannot
    // continue using the account after the registration is rejected.
    await admin.auth().updateUser(userRecord.uid, { disabled: true });
    await admin.auth().revokeRefreshTokens(userRecord.uid);

    return new Response(
      JSON.stringify({ ok: true, exists: true, disabled: true }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  } catch (error) {
    if (error?.code === "auth/user-not-found") {
      // A pending response may not have an account yet; rejection can still
      // complete successfully in that case.
      return new Response(
        JSON.stringify({ ok: true, exists: false, disabled: false }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    console.error("Failed to revoke student login:", error);
    return new Response(
      JSON.stringify({ error: error?.message || "Failed to revoke student login" }),
      { status: 500, headers: { "Content-Type": "application/json" } }
    );
  }
}

export async function POST(request) {
  return await withAdminAuth(request, (req1) =>
    withRateLimit(60, 15 * 60 * 1000)(req1, (req2) =>
      validateInput(schema)(req2, handler)
    )
  );
}
