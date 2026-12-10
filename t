[1mdiff --git a/migrations.sql b/migrations.sql[m
[1mindex ad1d8f7..e94ea5d 100644[m
[1m--- a/migrations.sql[m
[1m+++ b/migrations.sql[m
[36m@@ -5,6 +5,8 @@[m [mUSE lookbook_psa;[m
 -- 1. Utenti[m
 CREATE TABLE users ([m
   id INT AUTO_INCREMENT PRIMARY KEY,[m
[32m+[m[32m  first_name VARCHAR(80) NULL,[m
[32m+[m[32m  last_name VARCHAR(80) NULL,[m
   username VARCHAR(50) NOT NULL UNIQUE,[m
   email VARCHAR(120) NOT NULL UNIQUE,[m
   wallet_balance DECIMAL(10,2) NOT NULL DEFAULT 0.00,[m
[36m@@ -22,6 +24,7 @@[m [mCREATE TABLE products ([m
   grade DECIMAL(3,1) NOT NULL,[m
   cert_number VARCHAR(50) NOT NULL,[m
   image_url VARCHAR(255) NULL,[m
[32m+[m[32m  photos JSON NULL,[m
   estimated_value DECIMAL(10,2) NOT NULL,[m
   notes TEXT,[m
   status ENUM('available', 'in_negotiation', 'in_collection', 'completed', 'donated') DEFAULT 'available',[m
[36m@@ -91,6 +94,38 @@[m [mCREATE TABLE slab_reports ([m
 -- completo, che inizia con DROP DATABASE IF EXISTS).[m
 USE lookbook_psa;[m
 [m
[32m+[m[32mSET @users_first_name_exists = ([m
[32m+[m[32m SELECT COUNT(*)[m
[32m+[m[32m FROM information_schema.columns[m
[32m+[m[32m WHERE table_schema = DATABASE()[m
[32m+[m[32m   AND table_name = 'users'[m
[32m+[m[32m   AND column_name = 'first_name'[m
[32m+[m[32m);[m
[32m+[m[32mSET @users_first_name_sql = IF([m
[32m+[m[32m @users_first_name_exists = 0,[m
[32m+[m[32m 'ALTER TABLE users ADD COLUMN first_name VARCHAR(80) NULL AFTER id',[m
[32m+[m[32m 'SELECT 1'[m
[32m+[m[32m);[m
[32m+[m[32mPREPARE users_first_name_stmt FROM @users_first_name_sql;[m
[32m+[m[32mEXECUTE users_first_name_stmt;[m
[32m+[m[32mDEALLOCATE PREPARE users_first_name_stmt;[m
[32m+[m
[32m+[m[32mSET @users_last_name_exists = ([m
[32m+[m[32m SELECT COUNT(*)[m
[32m+[m[32m FROM information_schema.columns[m
[32m+[m[32m WHERE table_schema = DATABASE()[m
[32m+[m[32m   AND table_name = 'users'[m
[32m+[m[32m   AND column_name = 'last_name'[m
[32m+[m[32m);[m
[32m+[m[32mSET @users_last_name_sql = IF([m
[32m+[m[32m @users_last_name_exists = 0,[m
[32m+[m[32m 'ALTER TABLE users ADD COLUMN last_name VARCHAR(80) NULL AFTER first_name',[m
[32m+[m[32m 'SELECT 1'[m
[32m+[m[32m);[m
[32m+[m[32mPREPARE users_last_name_stmt FROM @users_last_name_sql;[m
[32m+[m[32mEXECUTE users_last_name_stmt;[m
[32m+[m[32mDEALLOCATE PREPARE users_last_name_stmt;[m
[32m+[m
 ALTER TABLE swap_orders[m
  MODIFY COLUMN status[m
    ENUM('pending', 'accepted', 'rejected', 'cancelled', 'expired')[m
[36m@@ -147,6 +182,22 @@[m [mPREPARE products_image_url_stmt FROM @products_image_url_sql;[m
 EXECUTE products_image_url_stmt;[m
 DEALLOCATE PREPARE products_image_url_stmt;[m
 [m
[32m+[m[32mSET @products_photos_exists = ([m
[32m+[m[32m SELECT COUNT(*)[m
[32m+[m[32m FROM information_schema.columns[m
[32m+[m[32m WHERE table_schema = DATABASE()[m
[32m+[m[32m   AND table_name = 'products'[m
[32m+[m[32m   AND column_name = 'photos'[m
[32m+[m[32m);[m
[32m+[m[32mSET @products_photos_sql = IF([m
[32m+[m[32m @products_photos_exists = 0,[m
[32m+[m[32m 'ALTER TABLE products ADD COLUMN photos JSON NULL AFTER image_url',[m
[32m+[m[32m 'SELECT 1'[m
[32m+[m[32m);[m
[32m+[m[32mPREPARE products_photos_stmt FROM @products_photos_sql;[m
[32m+[m[32mEXECUTE products_photos_stmt;[m
[32m+[m[32mDEALLOCATE PREPARE products_photos_stmt;[m
[32m+[m
 ALTER TABLE slab_intakes[m
  MODIFY COLUMN status[m
    ENUM('to_photograph', 'awaiting_confirmation', 'ready', 'published')[m
