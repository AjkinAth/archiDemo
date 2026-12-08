import americano from '../assets/products/americano.svg?url&no-inline';
import bananaBread from '../assets/products/banana-bread.svg?url&no-inline';
import blueberryMuffin from '../assets/products/blueberry-muffin.svg?url&no-inline';
import butterCroissant from '../assets/products/butter-croissant.svg?url&no-inline';
import cappuccino from '../assets/products/cappuccino.svg?url&no-inline';
import chaiLatte from '../assets/products/chai-latte.svg?url&no-inline';
import chocolateChipCookie from '../assets/products/chocolate-chip-cookie.svg?url&no-inline';
import coldBrew from '../assets/products/cold-brew.svg?url&no-inline';
import dripCoffee from '../assets/products/drip-coffee.svg?url&no-inline';
import espresso from '../assets/products/espresso.svg?url&no-inline';
import herbalTea from '../assets/products/herbal-tea.svg?url&no-inline';
import matchaLatte from '../assets/products/matcha-latte.svg?url&no-inline';
import mocha from '../assets/products/mocha.svg?url&no-inline';
import vanillaLatte from '../assets/products/vanilla-latte.svg?url&no-inline';

const productImages = {
    americano,
    'banana-bread': bananaBread,
    'blueberry-muffin': blueberryMuffin,
    'butter-croissant': butterCroissant,
    cappuccino,
    'chai-latte': chaiLatte,
    'chocolate-chip-cookie': chocolateChipCookie,
    'cold-brew': coldBrew,
    'drip-coffee': dripCoffee,
    espresso,
    'herbal-tea': herbalTea,
    'matcha-latte': matchaLatte,
    mocha,
    'vanilla-latte': vanillaLatte
};

export default function getProductImage(id) {
    return productImages[id] ?? null;
}

export function getProductImageUrl(product) {
    const image = product.image;
    if (!image) return getProductImage(product.id);
    // Menus can supply either an image filename or an explicit URL.
    return /[/:]/.test(image) ? image : `/data/images/${image}`;
}
