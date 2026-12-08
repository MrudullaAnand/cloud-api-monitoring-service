// Adds an existing Cognito user to the "admin" group.
//
//   npm run make-admin -- --email root@example.com
//
// Groups are written into the token at sign-in, so the user must get a NEW token afterwards.
import { AdminAddUserToGroupCommand, UserNotFoundException } from "@aws-sdk/client-cognito-identity-provider";
import { cognito, fail, fromEnv, readArgs } from "./cognito.js";

const poolId = fromEnv("USER_POOL_ID");
const { email } = readArgs();

try {
  await cognito.send(new AdminAddUserToGroupCommand({ UserPoolId: poolId, Username: email, GroupName: "admin" }));
} catch (error) {
  if (error instanceof UserNotFoundException) fail(`No user with email ${email}. Create it first with npm run create-test-user.`);
  throw error;
}
console.log(`${email} is now in group "admin". Get a new token (npm run -s get-token) to use admin routes.`);
