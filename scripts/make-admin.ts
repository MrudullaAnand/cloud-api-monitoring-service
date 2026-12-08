// Adds an existing Cognito user to the "admin" group.
//
//   npx tsx scripts/make-admin.ts --email root@example.com
//
// Groups are written into the token at sign-in, so the user must get a NEW token afterwards.
import { AdminAddUserToGroupCommand, UserNotFoundException } from "@aws-sdk/client-cognito-identity-provider";
import { cognito, fail, fromEnv, readArgs } from "./cognito.js";

const poolId = fromEnv("USER_POOL_ID");
const { email } = readArgs();

try {
  await cognito.send(new AdminAddUserToGroupCommand({ UserPoolId: poolId, Username: email, GroupName: "admin" }));
} catch (error) {
  if (error instanceof UserNotFoundException) fail(`No user with email ${email}. Create it first with npx tsx scripts/create-test-user.ts.`);
  throw error;
}
console.log(`${email} is now in group "admin". Get a new token (npx tsx scripts/get-token.ts) to use admin routes.`);
