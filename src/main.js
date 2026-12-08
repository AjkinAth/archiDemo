import Menu from './services/Menu.js';
import { initAppStatus } from './services/AppStatus.js';
import * as idb from 'idb';
import Store from './services/Store.js';
import { addToCart, load } from "./services/Order.js";
import router from './services/Router.js';
import Auth from './services/Auth.js';
import EmailAuth, { takeIdentityLink } from './services/EmailAuth.js';
import Mfa from './services/Mfa.js';
import { mountOAuth, finishOAuth } from './services/OAuth.js';
import './components/MenuPage.js';
import './components/ProductItem.js';
import './components/DetailsPage.js';
import './components/OrderPage.js';
import './components/CartItem.js';

window.idb = idb;
initAppStatus();
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("/sw.js").catch(error => {
    console.warn("Could not register the service worker.", error);
  });
}

window.addEventListener("DOMContentLoaded", () => {
  window.app = {};
  app.store = Store;
  void load();
  app.router = router;
  window.Auth = Auth;
  let identityLink = null;
  document.addEventListener("routechange", Auth.cancelCeremony);
  document.addEventListener("routechanged", ({ detail }) => {
    const link = history.state?.emailLink ? identityLink : null;
    identityLink = null;
    if (detail.to === "/login") {
      if (EmailAuth.mountLogin(detail.page, Auth, link)) return;
      const form = detail.page.querySelector("#formLogin");
      Auth.init();
      mountOAuth(form);
      if (finishOAuth(form, Auth)) return;
      Auth.renderGoogleButton();
      void Auth.autoLogin().finally(() => Auth.startAutofill(form));
    }
    if (detail.to === "/account") void Mfa.mount();
  });
  router.init(event => {
    const hashChange = event?.type === "hashchange";
    const link = takeIdentityLink(location, history, !hashChange);
    // A fragment change may also fire popstate. Once the token has been
    // scrubbed, its follow-up hashchange must leave the pending form intact.
    if (hashChange && !link) return;
    identityLink = link;
    void router.go(location.pathname, false);
  });
  void Menu.load().catch(error => console.error("Unable to load the menu.", error));

  const orderLink = document.querySelector(".order-link");
  const dropZone = document.querySelector(".site-header");
  const productType = "application/x-archidemo-product";
  dropZone.addEventListener("dragover", event => {
    if (!event.dataTransfer.types.includes(productType)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
  });
  dropZone.addEventListener("dragenter", event => {
    if (event.dataTransfer.types.includes(productType)) {
      orderLink.classList.add("cart-drop-target");
    }
  });
  dropZone.addEventListener("dragleave", event => {
    if (!dropZone.contains(event.relatedTarget)) {
      orderLink.classList.remove("cart-drop-target");
    }
  });
  dropZone.addEventListener("drop", async event => {
    const productId = event.dataTransfer.getData(productType);
    if (!productId) return;

    event.preventDefault();
    orderLink.classList.remove("cart-drop-target");
    try {
      await addToCart(productId);
    } catch (error) {
      console.error("Unable to add the dropped product to the cart.", error);
    }
  });
});

window.addEventListener("appcartchange", () => {
    const badge = document.getElementById("badge");
    const orderLink = document.querySelector(".order-link");
    if (!badge || !orderLink || !app.store) return;
    const qty = app.store.cart.reduce((acc, item) => acc + item.quantity, 0);
    badge.textContent = qty;
    badge.hidden = qty === 0;

    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;

    orderLink.classList.remove("cart-flash");
    badge.classList.remove("cart-badge-flash");
    void orderLink.offsetWidth;
    orderLink.classList.add("cart-flash");
    badge.classList.add("cart-badge-flash");
});
