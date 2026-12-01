ALTER TABLE "restaurant_menu_items"
ADD COLUMN "prep_time_minutes" INTEGER;

ALTER TABLE "restaurant_menu_items"
ADD CONSTRAINT "restaurant_menu_items_prep_time_minutes_check"
CHECK ("prep_time_minutes" IS NULL OR "prep_time_minutes" BETWEEN 1 AND 240);
