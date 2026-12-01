CREATE TABLE "restaurant_register_favorites" (
  "id" CHAR(24) NOT NULL,
  "company_id" CHAR(24) NOT NULL,
  "register_id" CHAR(24) NOT NULL,
  "menu_item_id" CHAR(24) NOT NULL,
  "created_by_id" CHAR(24),
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "restaurant_register_favorites_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "restaurant_register_favorites_company_fk"
    FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE NO ACTION,
  CONSTRAINT "restaurant_register_favorites_register_fk"
    FOREIGN KEY ("register_id") REFERENCES "pos_registers"("id") ON DELETE CASCADE ON UPDATE NO ACTION,
  CONSTRAINT "restaurant_register_favorites_menu_item_fk"
    FOREIGN KEY ("company_id", "menu_item_id")
    REFERENCES "restaurant_menu_items"("company_id", "id") ON DELETE CASCADE ON UPDATE NO ACTION
);

CREATE UNIQUE INDEX "restaurant_register_favorites_company_register_item_key"
  ON "restaurant_register_favorites"("company_id", "register_id", "menu_item_id");
CREATE INDEX "restaurant_register_favorites_company_register_idx"
  ON "restaurant_register_favorites"("company_id", "register_id");
