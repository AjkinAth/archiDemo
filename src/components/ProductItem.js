import { html, nothing, render } from "lit-html";
import { addToCart } from "../services/Order.js";
import { getProductImageUrl } from "../data/productImages.js";

export default class ProductItem extends HTMLElement {
    #product;

    constructor() {
        super();
        this.addEventListener("dragstart", event => {
            this.setAttribute("dragging", "");
            event.dataTransfer.effectAllowed = "copy";
            event.dataTransfer.setData("application/x-archidemo-product", this.product.id);
            event.dataTransfer.setData("text/plain", this.product.name);
        });
        this.addEventListener("dragend", () => this.removeAttribute("dragging"));
    }

    get product() {
        return this.#product;
    }

    set product(value) {
        this.#product = value;
        if (this.isConnected) this.render();
    }

    connectedCallback() {
        this.draggable = true;
        if (!this.#product && this.dataset.product) this.#product = JSON.parse(this.dataset.product);
        this.render();
    }

    render() {
        const product = this.#product;
        if (!product) return;
        render(html`
            <article class="product-card">
                <a class="product-link navlink" href=${`/product-${product.id}`}>
                    <div class="product-image-wrap">
                        <img src=${getProductImageUrl(product) || nothing} alt=${product.name} loading="lazy">
                        <span class="product-arrow" aria-hidden="true">↗</span>
                    </div>
                    <div class="product-copy">
                        <h4>${product.name}</h4>
                        <p class="description">${product.description}</p>
                        <p class="price">$${product.price.toFixed(2)}</p>
                    </div>
                </a>
                <button class="add-to-cart" type="button" aria-label="Add to order"
                    @click=${() => addToCart(product.id)}>
                    Add to order <span aria-hidden="true">+</span>
                </button>
            </article>
        `, this);
    }
}

customElements.define("product-item", ProductItem);
