// Creates a Cognito user that can sign in straight away, and puts them in the "user" group.
//
//   npx tsx scripts/create-test-user.ts --email alice@example.com [--password 'Some-long-Passw0rd']
//
// No password given -> a random one is generated and printed ONCE. No email is sent
// (MessageAction SUPPRESS), so this works with fake addresses too.
import { randomBytes } from "node:crypto";
import {
  AdminAddUserToGroupCommand,
  AdminCreateUserCommand,
  AdminSetUserPasswordCommand,
  UsernameExistsException,
} from "@aws-sdk/client-cognito-identity-provider";
import { cognito, fail, fromEnv, readArgs } from "./cognito.js";

const poolId = fromEnv("USER_POOL_ID");
const { email, password: given } = readArgs();
// Meets the pool's password policy: 12+ characters with lower case, upper case and digits.
const password = given ?? `Tst-${randomBytes(9).toString("base64url")}-a1B`;

try {
  await cognito.send(
    new AdminCreateUserCommand({
      UserPoolId: poolId,
      Username: email,
      UserAttributes: [
        { Name: "email", Value: email },
        { Name: "email_verified", Value: "true" },
      ],
      MessageAction: "SUPPRESS",
    }),
  );
} catch (error) {
  if (error instanceof UsernameExistsException) fail(`A user with email ${email} already exists.`);
  throw error;
}

// Without this the user would have to change a temporary password at first sign-in.
await cognito.send(new AdminSetUserPasswordCommand({ UserPoolId: poolId, Username: email, Password: password, Permanent: true }));
await cognito.send(new AdminAddUserToGroupCommand({ UserPoolId: poolId, Username: email, GroupName: "user" }));

console.log(`Created ${email} in group "user".`);
if (!given) console.log(`Password (shown once, store it somewhere safe): ${password}`);
console.log(`Next: npx tsx scripts/get-token.ts --email ${email} --password '<password>'`);
