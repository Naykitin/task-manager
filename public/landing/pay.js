// The pay page (/pay): opens Paddle's checkout for the transaction in ?_ptxn= (paddle.js
// does that by itself once initialized) and goes back to the app when it is paid. The
// page decides nothing: Pro is switched on by Paddle's message to the server.
const { token, env, app } = document.body.dataset;
const status = document.getElementById("pay-status");
const say = (text) => {
  status.textContent = text;
};
let paid = false;

if (!/^txn_[a-z0-9]+$/.test(new URLSearchParams(location.search).get("_ptxn") ?? "")) {
  say("There is nothing to pay here. Choose a plan in Naykit: Settings, Plan.");
} else if (!window.Paddle || !token) {
  say("The payment window could not load. An ad blocker may be stopping it; allow this page and reload.");
} else {
  if (env === "sandbox") window.Paddle.Environment.set("sandbox");
  window.Paddle.Initialize({
    token,
    checkout: { settings: { displayMode: "overlay", theme: "light", allowLogout: false, showAddDiscounts: false } },
    eventCallback(event) {
      if (event.name === "checkout.loaded") say("Complete the payment in the window.");
      if (event.name === "checkout.completed") {
        paid = true;
        say("Payment received. Taking you back to Naykit…");
        setTimeout(() => location.assign(`${app}/settings/plan?paid=1`), 1500);
      }
      if (event.name === "checkout.closed" && !paid) {
        say("The payment window was closed and nothing was charged. Reload this page to open it again.");
      }
      if (event.name === "checkout.error" && !paid) {
        say("The payment window could not open. Nothing was charged. Go back to Naykit and try again.");
      }
    },
  });
}
