// AUTO-GENERATED from app/src/data/menu.ts by tool/sync-menu-catalog.mjs.
// Do not edit by hand — run `npm run sync:menu` after changing app/src/data/menu.ts.

export interface GeneratedMenuCatalogEntry {
  name: string;
  price?: number;
  variantPrices?: Record<string, number>;
  multiSelect?: {
    maxSelect: number;
    variantPrices: Record<string, number>;
  };
}

export const GENERATED_MENU_CATALOG: Record<string, GeneratedMenuCatalogEntry> = {
  "sm1": {
    "name": "S1 – Hungarian Sausage",
    "price": 99
  },
  "sm2": {
    "name": "S2 – Pork Tocino",
    "price": 99
  },
  "sm3": {
    "name": "S3 – Shawarma Rice",
    "price": 99
  },
  "sm4": {
    "name": "S4 – Jumbo Hotdog",
    "price": 99
  },
  "sm5": {
    "name": "S5 – Korean Spam Musubi",
    "price": 99
  },
  "sm_sisig": {
    "name": "Luna's Pork Sisig",
    "price": 99
  },
  "cp_korean_bbq": {
    "name": "Korean Barbeque Poppers",
    "price": 99
  },
  "cp_korean_yangnyeom": {
    "name": "Korean Yangnyeom Poppers",
    "price": 99
  },
  "cp_lemon_glaze": {
    "name": "Lemon Glaze Poppers",
    "price": 99
  },
  "cp_teriyaki_gloss": {
    "name": "Teriyaki Gloss Poppers",
    "price": 99
  },
  "cp_creamy_cheese": {
    "name": "Creamy Cheese Poppers",
    "price": 99
  },
  "cp_mango_habanero": {
    "name": "Mango Habanero Poppers",
    "price": 99
  },
  "s1": {
    "name": "Shawarma Wrap",
    "variantPrices": {
      "Buy 1 Take 1": 99,
      "Solo": 60
    }
  },
  "s2": {
    "name": "Shawarma All Meat",
    "price": 80
  },
  "s4": {
    "name": "Shawarma Burger",
    "price": 95
  },
  "s5": {
    "name": "Shawarma Fries",
    "price": 99
  },
  "s6": {
    "name": "Shawarma Nachos",
    "price": 99
  },
  "s7": {
    "name": "Shawarma Quesadilla",
    "price": 99
  },
  "s8": {
    "name": "Nachos & Fries Overload",
    "variantPrices": {
      "Buddy (1–2 pax)": 99,
      "Barkada (3–5 pax)": 150
    }
  },
  "fd1": {
    "name": "D1 – Fries + Drink",
    "price": 55
  },
  "fd2": {
    "name": "D2 – Fries + Hotdog + Drink",
    "price": 65
  },
  "fd3": {
    "name": "D3 – Fries + Hotdog + Cheesestick + Drink",
    "price": 75
  },
  "fd4": {
    "name": "D4 – Fries + Hotdog + Cheesestick + Fried Siomai + Drink",
    "price": 89
  },
  "f4": {
    "name": "Buy 1 Take 1 French Fries",
    "price": 50,
    "multiSelect": {
      "maxSelect": 2,
      "variantPrices": {
        "Cheese": 0,
        "BBQ": 0,
        "Sour Cream": 0
      }
    }
  },
  "f3": {
    "name": "Large Fries",
    "price": 75,
    "multiSelect": {
      "maxSelect": 1,
      "variantPrices": {
        "Cheese": 0,
        "BBQ": 0,
        "Sour Cream": 0
      }
    }
  },
  "f5": {
    "name": "Bucket Fries",
    "price": 99,
    "multiSelect": {
      "maxSelect": 1,
      "variantPrices": {
        "Cheese": 0,
        "BBQ": 0,
        "Sour Cream": 0
      }
    }
  },
  "f2": {
    "name": "Terra Fries",
    "price": 150,
    "multiSelect": {
      "maxSelect": 3,
      "variantPrices": {
        "Cheese": 0,
        "BBQ": 0,
        "Sour Cream": 0
      }
    }
  },
  "c1": {
    "name": "Combo 1 – Burger + Fries",
    "price": 60
  },
  "c2": {
    "name": "Combo 2 – Shawarma Wrap + Fries",
    "price": 99
  },
  "sc1": {
    "name": "Super Combo 1 – Burger + Fries + Drink",
    "price": 99
  },
  "sc2": {
    "name": "Super Combo 2 – Shawarma Wrap + Fries + Drink",
    "price": 128
  },
  "c3": {
    "name": "Couple Snack Combo",
    "price": 169
  },
  "c4_wrap_burger": {
    "name": "Combo 4 – Shawarma Wrap + Burger + Fries",
    "price": 139
  },
  "s10": {
    "name": "Combo 6 – Shawarma Wrap + Shawarma Burger + Drink",
    "price": 150
  },
  "c4": {
    "name": "Combo Promo - Halo Halo + Fries + Shawarma Wrap",
    "price": 149
  },
  "e1": {
    "name": "Quesadilla",
    "price": 75
  },
  "e3": {
    "name": "Mango Graham Ice Cream",
    "price": 65
  },
  "e4": {
    "name": "Luna Leche Flan",
    "price": 20
  },
  "e5": {
    "name": "Ube Halo Ice Cream",
    "price": 65
  },
  "e6": {
    "name": "Choco Oreo Ice Cream",
    "price": 65
  },
  "e7": {
    "name": "Vanilla Cheese Ice Cream",
    "price": 65
  },
  "c_taro": {
    "name": "Purple Taro",
    "price": 39
  },
  "c_cnc": {
    "name": "Cookies N Cream",
    "price": 39
  },
  "c_dark": {
    "name": "Dark Chocolate",
    "price": 39
  },
  "c_forest": {
    "name": "Black Forest",
    "price": 39
  },
  "c_flan": {
    "name": "Leche Flan",
    "price": 39
  },
  "c_straw": {
    "name": "Strawberry",
    "price": 39
  },
  "c_rocky": {
    "name": "Rocky Road",
    "price": 39
  },
  "c_kisses": {
    "name": "Choco Kisses",
    "price": 39
  },
  "c_3for100": {
    "name": "3 for ₱100 Coolers",
    "price": 100,
    "multiSelect": {
      "maxSelect": 3,
      "variantPrices": {
        "Purple Taro": 0,
        "Cookies N Cream": 0,
        "Dark Chocolate": 0,
        "Black Forest": 0,
        "Leche Flan": 0,
        "Strawberry": 0,
        "Rocky Road": 0,
        "Choco Kisses": 0
      }
    }
  },
  "ls1": {
    "name": "Classic Lemonade",
    "price": 49
  },
  "ls5": {
    "name": "Blue Lemonade",
    "price": 49
  },
  "ls3": {
    "name": "Lemon Strawberry",
    "price": 49
  },
  "ls4": {
    "name": "Lemon Cucumber",
    "price": 49
  },
  "oc1": {
    "name": "Cookies & Cream Overload",
    "price": 65
  },
  "oc2": {
    "name": "Chocolate Oreo",
    "price": 65
  },
  "oc3": {
    "name": "Strawberry Oreo",
    "price": 65
  },
  "oc4": {
    "name": "Milo Oreo Float",
    "price": 65
  },
  "mc1": {
    "name": "Milo Dinosaur",
    "price": 65
  },
  "mc2": {
    "name": "Milo Float",
    "price": 65
  },
  "mc3": {
    "name": "Milo Crunch",
    "price": 65
  },
  "mc4": {
    "name": "Milo Oreo",
    "price": 65
  },
  "cf_coke": {
    "name": "Coke Float",
    "price": 49
  },
  "cf_chuckie": {
    "name": "Chuckie Float",
    "price": 65
  },
  "cf_milo": {
    "name": "Cream Milo Float",
    "price": 65
  },
  "cf_cnc": {
    "name": "Cookies and Cream Float",
    "price": 65
  },
  "cf_latte": {
    "name": "Cafe Latte",
    "price": 49
  },
  "cf_macchiato": {
    "name": "Caramel Macchiato",
    "price": 49
  },
  "cf_cappuccino": {
    "name": "Ice Cappuccino",
    "price": 49
  },
  "cf_choc_coffee": {
    "name": "Chocolate Coffee",
    "price": 49
  },
  "b1": {
    "name": "Burger Patty",
    "price": 55
  },
  "b2": {
    "name": "Ham & Cheese",
    "price": 55
  },
  "b3": {
    "name": "Cheese Burger",
    "price": 65
  },
  "b4": {
    "name": "Burger with Egg",
    "price": 85
  },
  "b5": {
    "name": "Cheese & Egg Burger",
    "price": 95
  }
};

export const GENERATED_MENU_PRICES: Record<string, number[]> = {
  "S1 – Hungarian Sausage": [
    99
  ],
  "S2 – Pork Tocino": [
    99
  ],
  "S3 – Shawarma Rice": [
    99
  ],
  "S4 – Jumbo Hotdog": [
    99
  ],
  "S5 – Korean Spam Musubi": [
    99
  ],
  "Luna's Pork Sisig": [
    99
  ],
  "Korean Barbeque Poppers": [
    99
  ],
  "Korean Yangnyeom Poppers": [
    99
  ],
  "Lemon Glaze Poppers": [
    99
  ],
  "Teriyaki Gloss Poppers": [
    99
  ],
  "Creamy Cheese Poppers": [
    99
  ],
  "Mango Habanero Poppers": [
    99
  ],
  "Shawarma Wrap": [
    99,
    60
  ],
  "Shawarma All Meat": [
    80
  ],
  "Shawarma Burger": [
    95
  ],
  "Shawarma Fries": [
    99
  ],
  "Shawarma Nachos": [
    99
  ],
  "Shawarma Quesadilla": [
    99
  ],
  "Nachos & Fries Overload": [
    99,
    150
  ],
  "D1 – Fries + Drink": [
    55
  ],
  "D2 – Fries + Hotdog + Drink": [
    65
  ],
  "D3 – Fries + Hotdog + Cheesestick + Drink": [
    75
  ],
  "D4 – Fries + Hotdog + Cheesestick + Fried Siomai + Drink": [
    89
  ],
  "Buy 1 Take 1 French Fries": [
    50
  ],
  "Large Fries": [
    75
  ],
  "Bucket Fries": [
    99
  ],
  "Terra Fries": [
    150
  ],
  "Combo 1 – Burger + Fries": [
    60
  ],
  "Combo 2 – Shawarma Wrap + Fries": [
    99
  ],
  "Super Combo 1 – Burger + Fries + Drink": [
    99
  ],
  "Super Combo 2 – Shawarma Wrap + Fries + Drink": [
    128
  ],
  "Couple Snack Combo": [
    169
  ],
  "Combo 4 – Shawarma Wrap + Burger + Fries": [
    139
  ],
  "Combo 6 – Shawarma Wrap + Shawarma Burger + Drink": [
    150
  ],
  "Combo Promo - Halo Halo + Fries + Shawarma Wrap": [
    149
  ],
  "Quesadilla": [
    75
  ],
  "Mango Graham Ice Cream": [
    65
  ],
  "Luna Leche Flan": [
    20
  ],
  "Ube Halo Ice Cream": [
    65
  ],
  "Choco Oreo Ice Cream": [
    65
  ],
  "Vanilla Cheese Ice Cream": [
    65
  ],
  "Purple Taro": [
    39
  ],
  "Cookies N Cream": [
    39
  ],
  "Dark Chocolate": [
    39
  ],
  "Black Forest": [
    39
  ],
  "Leche Flan": [
    39
  ],
  "Strawberry": [
    39
  ],
  "Rocky Road": [
    39
  ],
  "Choco Kisses": [
    39
  ],
  "3 for ₱100 Coolers": [
    100
  ],
  "Classic Lemonade": [
    49
  ],
  "Blue Lemonade": [
    49
  ],
  "Lemon Strawberry": [
    49
  ],
  "Lemon Cucumber": [
    49
  ],
  "Cookies & Cream Overload": [
    65
  ],
  "Chocolate Oreo": [
    65
  ],
  "Strawberry Oreo": [
    65
  ],
  "Milo Oreo Float": [
    65
  ],
  "Milo Dinosaur": [
    65
  ],
  "Milo Float": [
    65
  ],
  "Milo Crunch": [
    65
  ],
  "Milo Oreo": [
    65
  ],
  "Coke Float": [
    49
  ],
  "Chuckie Float": [
    65
  ],
  "Cream Milo Float": [
    65
  ],
  "Cookies and Cream Float": [
    65
  ],
  "Cafe Latte": [
    49
  ],
  "Caramel Macchiato": [
    49
  ],
  "Ice Cappuccino": [
    49
  ],
  "Chocolate Coffee": [
    49
  ],
  "Burger Patty": [
    55
  ],
  "Ham & Cheese": [
    55
  ],
  "Cheese Burger": [
    65
  ],
  "Burger with Egg": [
    85
  ],
  "Cheese & Egg Burger": [
    95
  ]
};

export const GENERATED_VARIANT_PRICES: Record<string, Record<string, number>> = {
  "Shawarma Wrap": {
    "Buy 1 Take 1": 99,
    "Solo": 60
  },
  "Nachos & Fries Overload": {
    "Buddy (1–2 pax)": 99,
    "Barkada (3–5 pax)": 150
  }
};

/** Section-header labels; a custom item may not reuse one or it collides in the kiosk list. */
export const GENERATED_SECTION_TITLES: string[] = [
  "Coolers",
  "LEMON SERIES",
  "OREO CRAZE",
  "MILO CRAZE",
  "CREAM FLOAT CRAZE",
  "COFFEE FOAM"
];
