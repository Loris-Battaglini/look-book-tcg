CREATE DATABASE IF NOT EXISTS lookbook_psa;
USE lookbook_psa;

CREATE TABLE IF NOT EXISTS users (
  id INT AUTO_INCREMENT PRIMARY KEY,
  first_name VARCHAR(100) NOT NULL,
  last_name VARCHAR(100) NOT NULL,
  email VARCHAR(150) NOT NULL UNIQUE,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS products (
  id INT AUTO_INCREMENT PRIMARY KEY,
  owner_id INT NOT NULL,
  name VARCHAR(150) NOT NULL,
  set_code VARCHAR(30) NULL,
  card_number VARCHAR(50) NULL,
  psa_grade TINYINT NOT NULL,
  cert_number VARCHAR(50) NULL,
  notes TEXT NULL,
  price DECIMAL(10, 2) NULL,
  status ENUM('AVAILABLE', 'IN_SWAP', 'SWAPPED') DEFAULT 'AVAILABLE',
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_products_owner FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS product_photos (
  id INT AUTO_INCREMENT PRIMARY KEY,
  product_id INT NOT NULL,
  file_path VARCHAR(255) NOT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_photos_product FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS swap_orders (
  id INT AUTO_INCREMENT PRIMARY KEY,
  proposer_id INT NOT NULL,
  receiver_id INT NOT NULL,
  status ENUM('PENDING', 'ACCEPTED', 'REJECTED', 'CANCELLED') DEFAULT 'PENDING',
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_swap_proposer FOREIGN KEY (proposer_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT fk_swap_receiver FOREIGN KEY (receiver_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS swap_order_products (
  id INT AUTO_INCREMENT PRIMARY KEY,
  swap_order_id INT NOT NULL,
  product_id INT NOT NULL,
  offered_by_user_id INT NOT NULL,
  CONSTRAINT fk_sop_order FOREIGN KEY (swap_order_id) REFERENCES swap_orders(id) ON DELETE CASCADE,
  CONSTRAINT fk_sop_product FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE,
  CONSTRAINT fk_sop_user FOREIGN KEY (offered_by_user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS charities (
  id INT AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(150) NOT NULL,
  description TEXT NOT NULL,
  focus_area VARCHAR(100) NOT NULL
);

INSERT INTO charities (name, description, focus_area) VALUES
('Giocare in Corsia', 'Progetti ludici e creativi per bambini e ragazzi in ospedale.', 'Infanzia e benessere'),
('Ludoteche Solidali', 'Spazi di aggregazione e gioco educativo per giovani in contesti fragili.', 'Educazione e inclusione');