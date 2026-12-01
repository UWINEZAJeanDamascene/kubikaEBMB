ALTER TABLE "restaurant_orders"
  ADD COLUMN "merged_into_order_id" CHAR(24);

CREATE TABLE "restaurant_menu_variants" (
  "id" CHAR(24) NOT NULL,
  "company_id" CHAR(24) NOT NULL,
  "menu_item_id" CHAR(24) NOT NULL,
  "name" VARCHAR(120) NOT NULL,
  "price" DECIMAL(19,4) NOT NULL,
  "display_order" INTEGER NOT NULL DEFAULT 0,
  "is_available" BOOLEAN NOT NULL DEFAULT TRUE,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "restaurant_menu_variants_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "restaurant_menu_variants_company_id_fkey"
    FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "restaurant_menu_variants_company_item_fkey"
    FOREIGN KEY ("company_id", "menu_item_id")
    REFERENCES "restaurant_menu_items"("company_id", "id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "restaurant_menu_variants_price_check" CHECK ("price" >= 0),
  CONSTRAINT "restaurant_menu_variants_order_check" CHECK ("display_order" >= 0)
);
CREATE UNIQUE INDEX "restaurant_menu_variants_company_id_id_key"
  ON "restaurant_menu_variants"("company_id", "id");
CREATE UNIQUE INDEX "restaurant_menu_variants_company_item_name_key"
  ON "restaurant_menu_variants"("company_id", "menu_item_id", "name");
CREATE INDEX "restaurant_menu_variants_company_item_available_order_idx"
  ON "restaurant_menu_variants"("company_id", "menu_item_id", "is_available", "display_order");

CREATE TABLE "restaurant_menu_variant_recipe_ingredients" (
  "id" CHAR(24) NOT NULL,
  "company_id" CHAR(24) NOT NULL,
  "variant_id" CHAR(24) NOT NULL,
  "product_id" CHAR(24) NOT NULL,
  "quantity" DECIMAL(19,6) NOT NULL,
  "unit_code" VARCHAR(24) NOT NULL,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "restaurant_menu_variant_recipe_ingredients_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "restaurant_menu_variant_recipes_company_id_fkey"
    FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "restaurant_menu_variant_recipes_company_variant_fkey"
    FOREIGN KEY ("company_id", "variant_id")
    REFERENCES "restaurant_menu_variants"("company_id", "id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "restaurant_menu_variant_recipes_quantity_check" CHECK ("quantity" > 0)
);
CREATE UNIQUE INDEX "restaurant_variant_recipes_company_variant_product_key"
  ON "restaurant_menu_variant_recipe_ingredients"("company_id", "variant_id", "product_id");
CREATE INDEX "restaurant_variant_recipes_company_product_idx"
  ON "restaurant_menu_variant_recipe_ingredients"("company_id", "product_id");

CREATE TABLE "restaurant_menu_combo_groups" (
  "id" CHAR(24) NOT NULL,
  "company_id" CHAR(24) NOT NULL,
  "menu_item_id" CHAR(24) NOT NULL,
  "name" VARCHAR(120) NOT NULL,
  "min_selections" INTEGER NOT NULL DEFAULT 1,
  "max_selections" INTEGER NOT NULL DEFAULT 1,
  "display_order" INTEGER NOT NULL DEFAULT 0,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "restaurant_menu_combo_groups_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "restaurant_menu_combo_groups_company_id_fkey"
    FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "restaurant_menu_combo_groups_company_item_fkey"
    FOREIGN KEY ("company_id", "menu_item_id")
    REFERENCES "restaurant_menu_items"("company_id", "id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "restaurant_menu_combo_groups_selection_check"
    CHECK ("min_selections" >= 0 AND "max_selections" >= "min_selections" AND "max_selections" <= 20),
  CONSTRAINT "restaurant_menu_combo_groups_order_check" CHECK ("display_order" >= 0)
);
CREATE UNIQUE INDEX "restaurant_menu_combo_groups_company_id_id_key"
  ON "restaurant_menu_combo_groups"("company_id", "id");
CREATE UNIQUE INDEX "restaurant_menu_combo_groups_company_item_name_key"
  ON "restaurant_menu_combo_groups"("company_id", "menu_item_id", "name");
CREATE INDEX "restaurant_menu_combo_groups_company_item_order_idx"
  ON "restaurant_menu_combo_groups"("company_id", "menu_item_id", "display_order");

CREATE TABLE "restaurant_menu_combo_options" (
  "id" CHAR(24) NOT NULL,
  "company_id" CHAR(24) NOT NULL,
  "group_id" CHAR(24) NOT NULL,
  "component_menu_item_id" CHAR(24) NOT NULL,
  "quantity" DECIMAL(10,4) NOT NULL DEFAULT 1,
  "display_order" INTEGER NOT NULL DEFAULT 0,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "restaurant_menu_combo_options_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "restaurant_menu_combo_options_company_id_fkey"
    FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "restaurant_menu_combo_options_company_group_fkey"
    FOREIGN KEY ("company_id", "group_id")
    REFERENCES "restaurant_menu_combo_groups"("company_id", "id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "restaurant_menu_combo_options_company_component_fkey"
    FOREIGN KEY ("company_id", "component_menu_item_id")
    REFERENCES "restaurant_menu_items"("company_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "restaurant_menu_combo_options_quantity_check" CHECK ("quantity" > 0),
  CONSTRAINT "restaurant_menu_combo_options_order_check" CHECK ("display_order" >= 0)
);
CREATE UNIQUE INDEX "restaurant_menu_combo_options_company_id_id_key"
  ON "restaurant_menu_combo_options"("company_id", "id");
CREATE UNIQUE INDEX "restaurant_menu_combo_options_company_group_item_key"
  ON "restaurant_menu_combo_options"("company_id", "group_id", "component_menu_item_id");
CREATE INDEX "restaurant_menu_combo_options_company_component_idx"
  ON "restaurant_menu_combo_options"("company_id", "component_menu_item_id");

CREATE TABLE "restaurant_courses" (
  "id" CHAR(24) NOT NULL,
  "company_id" CHAR(24) NOT NULL,
  "name" VARCHAR(80) NOT NULL,
  "display_order" INTEGER NOT NULL DEFAULT 0,
  "is_active" BOOLEAN NOT NULL DEFAULT TRUE,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "restaurant_courses_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "restaurant_courses_company_id_fkey"
    FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "restaurant_courses_order_check" CHECK ("display_order" >= 0)
);
CREATE UNIQUE INDEX "restaurant_courses_company_id_id_key"
  ON "restaurant_courses"("company_id", "id");
CREATE UNIQUE INDEX "restaurant_courses_company_name_key"
  ON "restaurant_courses"("company_id", "name");
CREATE INDEX "restaurant_courses_company_active_order_idx"
  ON "restaurant_courses"("company_id", "is_active", "display_order");
