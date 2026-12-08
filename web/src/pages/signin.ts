// Sign-in page. The password goes to the Cognito library only (SRP), never to our API.
import { message, pageTitle, type App } from "../app.js";
import { SignInError } from "../auth.js";
import { h, replaceChildren } from "../dom.js";

export function signInPage(app: App, view: HTMLElement): void {
  if (app.user()) {
    app.navigate("#/");
    return;
  }

  const email = h("input", { id: "email", name: "email", type: "email", autocomplete: "username", required: true });
  const password = h("input", { id: "password", name: "password", type: "password", autocomplete: "current-password", required: true });
  const submit = h("button", { type: "submit" }, "Sign in");
  const status = h("div", { class: "form-status" });
  const form = h(
    "form",
    { novalidate: true, "aria-describedby": "signin-help" },
    h("p", { id: "signin-help", class: "hint" }, "Accounts are created by an admin. Use the email and password you were given."),
    h("label", { for: "email" }, "Email"),
    email,
    h("label", { for: "password" }, "Password"),
    password,
    status,
    h("div", { class: "actions" }, submit),
  );

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!email.value.trim() || !password.value) {
      replaceChildren(status, message("Enter your email and password.", "error"));
      (email.value.trim() ? password : email).focus();
      return;
    }
    submit.disabled = true;
    replaceChildren(status, h("p", { role: "status" }, "Signing in..."));
    try {
      const result = await app.auth.signIn(email.value, password.value);
      if (result.status === "new-password-required") {
        showNewPasswordForm(app, view, result.complete);
        return;
      }
      app.navigate("#/");
    } catch (error) {
      replaceChildren(status, message(error instanceof SignInError ? error.message : "Sign-in failed. Please try again.", "error"));
      password.value = "";
      password.focus();
    } finally {
      submit.disabled = false;
    }
  });

  replaceChildren(view, pageTitle("Sign in"), form);
}

/** First sign-in with a temporary password: Cognito asks for a new one. */
function showNewPasswordForm(app: App, view: HTMLElement, complete: (password: string) => Promise<void>): void {
  const password = h("input", { id: "new-password", type: "password", autocomplete: "new-password", required: true, "aria-describedby": "new-password-help" });
  const status = h("div", { class: "form-status" });
  const submit = h("button", { type: "submit" }, "Save new password");
  const form = h(
    "form",
    { novalidate: true },
    h("label", { for: "new-password" }, "New password"),
    password,
    h("p", { id: "new-password-help", class: "hint" }, "At least 12 characters, with upper case, lower case and a digit."),
    status,
    h("div", { class: "actions" }, submit),
  );
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    submit.disabled = true;
    try {
      await complete(password.value);
      app.navigate("#/");
    } catch (error) {
      replaceChildren(status, message(error instanceof SignInError ? error.message : "Could not save the password.", "error"));
      password.focus();
    } finally {
      submit.disabled = false;
    }
  });
  replaceChildren(view, pageTitle("Choose a new password"), h("p", {}, "This is your first sign-in. Please choose your own password."), form);
  view.querySelector<HTMLElement>("h1")?.focus();
}
