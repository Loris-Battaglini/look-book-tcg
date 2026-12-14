DROP DATABASE IF EXISTS lookbook_psa;
CREATE DATABASE lookbook_psa CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
USE lookbook_psa;

-- 1. Utenti
CREATE TABLE users (
  id INT AUTO_INCREMENT PRIMARY KEY,
  first_name VARCHAR(80) NULL,
  last_name VARCHAR(80) NULL,
  username VARCHAR(50) NOT NULL UNIQUE,
  email VARCHAR(120) NOT NULL UNIQUE,
  wallet_balance DECIMAL(10,2) NOT NULL DEFAULT 0.00,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- 2. Carte gradate (PSA, BGS, CGC, ARS, TAG, ecc.)
CREATE TABLE products (
  id INT AUTO_INCREMENT PRIMARY KEY,
  owner_id INT NOT NULL,
  title VARCHAR(150) NOT NULL,
  set_name VARCHAR(100),
  language VARCHAR(30) DEFAULT 'EN',
  grading_company VARCHAR(20) NOT NULL,
  grade DECIMAL(3,1) NOT NULL,
  cert_number VARCHAR(50) NOT NULL,
  image_url VARCHAR(255) NULL,
  photos JSON NULL,
  estimated_value DECIMAL(10,2) NOT NULL,
  notes TEXT,
  status ENUM('available', 'in_negotiation', 'in_collection', 'completed', 'donated') DEFAULT 'available',
  final_value DECIMAL(10,2) NULL,
  completed_at TIMESTAMP NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_products_owner FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT uq_slab_cert UNIQUE (grading_company, cert_number)
);

-- 3. Scambi (multi-carta + conguaglio in denaro)
CREATE TABLE swap_orders (
  id INT AUTO_INCREMENT PRIMARY KEY,
  proposer_id INT NOT NULL,
  receiver_id INT NOT NULL,
  cash_adjustment DECIMAL(10,2) NOT NULL DEFAULT 0.00,
  status ENUM('pending', 'awaiting_payment', 'accepted', 'rejected', 'cancelled', 'expired') DEFAULT 'pending',
  message TEXT,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT fk_swap_proposer FOREIGN KEY (proposer_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT fk_swap_receiver FOREIGN KEY (receiver_id) REFERENCES users(id) ON DELETE CASCADE,
  INDEX idx_swap_orders_created_at (created_at),
  INDEX idx_swap_orders_status (status),
  INDEX idx_swap_orders_status_created_at (status, created_at)
);

CREATE TABLE wallet_transactions (
  id INT AUTO_INCREMENT PRIMARY KEY,
  user_id INT NOT NULL,
  swap_order_id INT NOT NULL,
  amount DECIMAL(10,2) NOT NULL,
  direction ENUM('debit', 'credit') NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_wallet_transactions_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT fk_wallet_transactions_swap FOREIGN KEY (swap_order_id) REFERENCES swap_orders(id) ON DELETE CASCADE,
  INDEX idx_wallet_transactions_user_id (user_id),
  INDEX idx_wallet_transactions_swap_order_id (swap_order_id)
);

-- 4. Carte coinvolte in uno scambio ('offered' = offerte da chi propone, 'requested' = richieste al ricevente)
CREATE TABLE swap_order_products (
  id INT AUTO_INCREMENT PRIMARY KEY,
  swap_order_id INT NOT NULL,
  product_id INT NOT NULL,
  side ENUM('offered', 'requested') NOT NULL,
  CONSTRAINT fk_sop_order FOREIGN KEY (swap_order_id) REFERENCES swap_orders(id) ON DELETE CASCADE,
  CONSTRAINT fk_sop_product FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE,
  UNIQUE INDEX idx_swap_order_products_order_product (swap_order_id, product_id)
);

CREATE TABLE slab_reports (
  id INT AUTO_INCREMENT PRIMARY KEY,
  reporter_user_id INT NOT NULL,
  existing_product_id INT NOT NULL,
  grading_company VARCHAR(20) NOT NULL,
  cert_number VARCHAR(50) NOT NULL,
  attempted_title VARCHAR(150),
  notes TEXT,
  status ENUM('pending_review', 'resolved') DEFAULT 'pending_review',
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_reports_user FOREIGN KEY (reporter_user_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT fk_reports_product FOREIGN KEY (existing_product_id) REFERENCES products(id) ON DELETE CASCADE
);

-- Per un database esistente, eseguire questo blocco additivo (non rilanciare il file
-- completo, che inizia con DROP DATABASE IF EXISTS).
USE lookbook_psa;

SET @users_first_name_exists = (
 SELECT COUNT(*)
 FROM information_schema.columns
 WHERE table_schema = DATABASE()
   AND table_name = 'users'
   AND column_name = 'first_name'
);
SET @users_first_name_sql = IF(
 @users_first_name_exists = 0,
 'ALTER TABLE users ADD COLUMN first_name VARCHAR(80) NULL AFTER id',
 'SELECT 1'
);
PREPARE users_first_name_stmt FROM @users_first_name_sql;
EXECUTE users_first_name_stmt;
DEALLOCATE PREPARE users_first_name_stmt;

SET @users_last_name_exists = (
 SELECT COUNT(*)
 FROM information_schema.columns
 WHERE table_schema = DATABASE()
   AND table_name = 'users'
   AND column_name = 'last_name'
);
SET @users_last_name_sql = IF(
 @users_last_name_exists = 0,
 'ALTER TABLE users ADD COLUMN last_name VARCHAR(80) NULL AFTER first_name',
 'SELECT 1'
);
PREPARE users_last_name_stmt FROM @users_last_name_sql;
EXECUTE users_last_name_stmt;
DEALLOCATE PREPARE users_last_name_stmt;

ALTER TABLE swap_orders
 MODIFY COLUMN status
   ENUM('pending', 'awaiting_payment', 'accepted', 'rejected', 'cancelled', 'expired')
   DEFAULT 'pending';

SET @swap_status_created_index_exists = (
 SELECT COUNT(*)
 FROM information_schema.statistics
 WHERE table_schema = DATABASE()
   AND table_name = 'swap_orders'
   AND index_name = 'idx_swap_orders_status_created_at'
);
SET @swap_status_created_index_sql = IF(
 @swap_status_created_index_exists = 0,
 'ALTER TABLE swap_orders ADD INDEX idx_swap_orders_status_created_at (status, created_at)',
 'SELECT 1'
);
PREPARE swap_status_created_index_stmt FROM @swap_status_created_index_sql;
EXECUTE swap_status_created_index_stmt;
DEALLOCATE PREPARE swap_status_created_index_stmt;

CREATE TABLE IF NOT EXISTS slab_intakes (
  id INT AUTO_INCREMENT PRIMARY KEY,
  owner_id INT NOT NULL,
  title VARCHAR(150) NOT NULL,
  set_name VARCHAR(100) NULL,
  grading_company VARCHAR(20) NOT NULL,
  grade DECIMAL(3,1) NOT NULL,
  cert_number VARCHAR(50) NULL,
  recognized_cert_number VARCHAR(50) NULL,
  photo_url VARCHAR(255) NULL,
  status ENUM('to_photograph', 'awaiting_confirmation', 'ready', 'published') NOT NULL DEFAULT 'to_photograph',
  cert_confirmed_at TIMESTAMP NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT fk_slab_intakes_owner FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE CASCADE,
  UNIQUE INDEX uq_slab_intakes_certificate (grading_company, cert_number),
  INDEX idx_slab_intakes_owner_status (owner_id, status, created_at)
);

SET @products_image_url_exists = (
 SELECT COUNT(*)
 FROM information_schema.columns
 WHERE table_schema = DATABASE()
   AND table_name = 'products'
   AND column_name = 'image_url'
);
SET @products_image_url_sql = IF(
 @products_image_url_exists = 0,
 'ALTER TABLE products ADD COLUMN image_url VARCHAR(255) NULL AFTER cert_number',
 'SELECT 1'
);
PREPARE products_image_url_stmt FROM @products_image_url_sql;
EXECUTE products_image_url_stmt;
DEALLOCATE PREPARE products_image_url_stmt;

SET @products_photos_exists = (
 SELECT COUNT(*)
 FROM information_schema.columns
 WHERE table_schema = DATABASE()
   AND table_name = 'products'
   AND column_name = 'photos'
);
SET @products_photos_sql = IF(
 @products_photos_exists = 0,
 'ALTER TABLE products ADD COLUMN photos JSON NULL AFTER image_url',
 'SELECT 1'
);
PREPARE products_photos_stmt FROM @products_photos_sql;
EXECUTE products_photos_stmt;
DEALLOCATE PREPARE products_photos_stmt;

ALTER TABLE slab_intakes
 MODIFY COLUMN status
   ENUM('to_photograph', 'awaiting_confirmation', 'ready', 'published')
   NOT NULL DEFAULT 'to_photograph';

-- Donazioni slab a iniziative partner.
ALTER TABLE products
 MODIFY COLUMN status
   ENUM('available', 'in_negotiation', 'in_collection', 'completed', 'donated')
   DEFAULT 'available';

CREATE TABLE IF NOT EXISTS partner_charities (
  id INT AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(150) NOT NULL,
  mission TEXT NOT NULL,
  city VARCHAR(100) NULL,
  contact_email VARCHAR(120) NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT uq_partner_charities_name UNIQUE (name)
);

INSERT IGNORE INTO partner_charities
  (name, mission, city, contact_email, is_active)
VALUES
  (
    'Percorsi di Collezionismo per Bambini',
    'Iniziative per avvicinare bambini e ragazzi al collezionismo attraverso progetti educativi.',
    NULL,
    NULL,
    TRUE
  ),
  (
    'Collezionismo nei Reparti Pediatrici',
    'Attivita ricreative con carte da collezione dedicate ai bambini nei reparti pediatrici.',
    NULL,
    NULL,
    TRUE
  ),
  (
    'Ludoteche e Scuole in Collezione',
    'Materiali e laboratori per ludoteche e scuole che promuovono il collezionismo consapevole.',
    NULL,
    NULL,
    TRUE
  );

CREATE TABLE IF NOT EXISTS slab_donations (
  id INT AUTO_INCREMENT PRIMARY KEY,
  product_id INT NOT NULL,
  donor_id INT NOT NULL,
  charity_id INT NOT NULL,
  dedication_note VARCHAR(500) NULL,
  status VARCHAR(30) NOT NULL DEFAULT 'donated',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT uq_slab_donations_product UNIQUE (product_id),
  CONSTRAINT fk_slab_donations_product
    FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE,
  CONSTRAINT fk_slab_donations_donor
    FOREIGN KEY (donor_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT fk_slab_donations_charity
    FOREIGN KEY (charity_id) REFERENCES partner_charities(id) ON DELETE RESTRICT,
  INDEX idx_slab_donations_donor_created (donor_id, created_at),
  INDEX idx_slab_donations_charity_created (charity_id, created_at)
);