# demo-services

Two tiny Spring Boot microservices used to exercise the web IDE:

* `order-service` — Java 21, Maven
* `inventory-service` — Groovy, Gradle

`OrderService.placeOrder` → `InventoryClient.reserve` → HTTP → `StockController.reserve` → `StockService.reserve`.
