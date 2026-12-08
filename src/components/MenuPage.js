import styles from './menu.css?inline';
import productStyles from './product-item.css?inline';
import { html, render } from 'lit-html';
import { repeat } from 'lit-html/directives/repeat.js';
import Menu from '../services/Menu.js';

export default class MenuPage extends HTMLElement {
    constructor() {
        super();
        this.root = this.attachShadow({ mode: "open" });
        const template = document.getElementById("menu-page-template");
        this.root.appendChild(template.content.cloneNode(true));
        const style = document.createElement("style");
        style.textContent = `${styles}\n${productStyles}`;
        this.root.appendChild(style);
        this.onMenuChange = () => this.render();
    }
    connectedCallback() {
        window.addEventListener("appmenuchange", this.onMenuChange);
        this.render();
    }

    disconnectedCallback() {
        window.removeEventListener("appmenuchange", this.onMenuChange);
    }

    render() {
        const menu = this.root.querySelector("#menu");
        const focused = this.root.activeElement;
        render(app.store.menu
            ? repeat(app.store.menu, category => category.id ?? category.name, category => html`
                <li>
                    <h3>${category.name}</h3>
                    <ul class="category">
                        ${repeat(category.products, product => product.id, product => html`
                            <product-item .product=${product}></product-item>
                        `)}
                    </ul>
                </li>
            `)
            : Menu.loadError
                ? html`<li>Unable to load the menu. <button type="button"
                    @click=${() => Menu.load().catch(error => console.error("Unable to load the menu.", error))}>Try again</button></li>`
                : html`<li>Loading...</li>`, menu);
        if (focused?.isConnected && this.root.activeElement !== focused) {
            focused.focus({ preventScroll: true });
        }
    }
}
customElements.define("menu-page", MenuPage);
