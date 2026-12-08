import orderStyles from './order.css?inline';
import { html, render } from 'lit-html';
import { repeat } from 'lit-html/directives/repeat.js';
import { clearCart, exportCart, importCart, removeFromCart } from '../services/Order.js';

export default class OrderPage extends HTMLElement {
  #fileMessage = "";
   #user = {
    name: "",
    phone: "",
    email: ""
  }
  constructor() {
      super();
  
      this.root = this.attachShadow({ mode: "open" });    
      const style = document.createElement("style");
      style.textContent = orderStyles;
      this.root.appendChild(style);
      const section = document.createElement("section");
      this.root.appendChild(section);
      this.onCartChange = () => this.render();
  }   

  connectedCallback() {
    window.addEventListener("appcartchange", this.onCartChange);
    this.render();
  }

  disconnectedCallback() {
    window.removeEventListener("appcartchange", this.onCartChange);
  }

  async #runFileAction(action) {
    const importing = action === importCart;
    try {
      await action();
      this.#fileMessage = importing ? "Cart imported." : "Cart exported.";
    } catch (error) {
      if (error.name === "AbortError") return;
      if (importing && (error instanceof SyntaxError || error.message === "File is invalid")) {
        console.warn("Invalid cart file.", error);
        this.#fileMessage = "File is invalid";
        window.alert(this.#fileMessage);
      } else {
        this.#fileMessage = importing
          ? "Could not read this cart. Try opening the file again."
          : "Could not save this cart. Try another file or location.";
      }
    }
    this.render();
  }
   
  render() {
    const cart = app.store.cart;
    const section = this.root.querySelector("section");
    const fileActions = typeof window.showOpenFilePicker === "function" ? html`
      <div class="cart-files">
        <button type="button" title="Replace your cart from a JSON file"
          @click=${() => this.#runFileAction(importCart)}>
          <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M12 16V4m-5 5 5-5 5 5M4 16v4h16v-4"/></svg>
          Import cart
        </button>
        ${typeof window.showSaveFilePicker === "function" ? html`
          <button type="button" @click=${() => this.#runFileAction(exportCart)}>
            <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M12 4v12m-5-5 5 5 5-5M4 16v4h16v-4"/></svg>
            Export cart
          </button>` : null}
      </div>
      <p class="cart-file-status" role="status">${this.#fileMessage}</p>` : null;
    if (cart.length === 0) {
      render(html`${fileActions}<p class="empty">Your order is empty</p>`, section);
      return;
    }

    const total = cart.reduce(
      (sum, item) => sum + item.quantity * item.product.price,
      0
    );

    const focused = this.root.activeElement;
    render(html`
      <h2>Your Order</h2>
      ${fileActions}
      <ul>
        ${repeat(cart, item => item.product.id, item => html`
          <li class="cart-row">
            <span class="qty">${item.quantity}x</span>
            <span class="name">${item.product.name}</span>
            <span class="price">$${item.product.price.toFixed(2)}</span>
            <a
              class="delete-button"
              href="#"
              aria-label="Remove ${item.product.name}"
              @click=${event => {
                event.preventDefault();
                void removeFromCart(item.product.id);
              }}
            >Remove</a>
          </li>
        `)}
        <li class="total-row">
          <p>Total</p>
          <p class="price-total">$${total.toFixed(2)}</p>
        </li>
      </ul>
      <form
        class="order-form"
        @submit=${async event => {
          event.preventDefault();
          const submit = event.currentTarget.querySelector(".submit-order");
          if (submit.disabled) return;
          submit.disabled = true;
          const { name, email } = this.#user;
          await clearCart();
          alert(`Thanks for your order ${name}. ${email ? "We will be sending you the receipt over email." : "Ask at the counter for a receipt."}`);
          this.#user.name = "";
          this.#user.email = "";
          this.#user.phone = "";
        }}
      >
        <div class="form-heading">
          <p class="eyebrow">ALMOST THERE</p>
          <h3>Where should we send your receipt?</h3>
          <p class="form-description">
            Add your contact details so we can have your order ready for you.
          </p>
        </div>
        <div class="form-fields">
          <div class="form-group">
            <label for="customer-name">Name</label>
            <input
              id="customer-name"
              name="name"
              type="text"
              autocomplete="name"
              required
              .value=${this.#user.name}
              @input=${event => { this.#user.name = event.currentTarget.value; }}
            />
          </div>
          <div class="form-group">
            <label for="customer-phone">Phone</label>
            <input
              id="customer-phone"
              name="phone"
              type="tel"
              autocomplete="tel"
              required
              .value=${this.#user.phone}
              @input=${event => { this.#user.phone = event.currentTarget.value; }}
            />
          </div>
          <div class="form-group email-field">
            <label for="customer-email">Email <span>(optional)</span></label>
            <input
              id="customer-email"
              name="email"
              type="email"
              autocomplete="email"
              .value=${this.#user.email}
              @input=${event => { this.#user.email = event.currentTarget.value; }}
            />
          </div>
        </div>
        <button class="submit-order" type="submit">
          Place your order <span aria-hidden="true">→</span>
        </button>
      </form>
    `, section);
    if (focused?.isConnected && this.root.activeElement !== focused) {
      focused.focus({ preventScroll: true });
    }
  }
}

customElements.define("order-page", OrderPage);
