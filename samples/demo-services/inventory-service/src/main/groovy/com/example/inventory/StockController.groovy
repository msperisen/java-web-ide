package com.example.inventory

import org.springframework.web.bind.annotation.*

@RestController
@RequestMapping('/api/stock')
class StockController {

    private final StockService stockService

    StockController(StockService stockService) {
        this.stockService = stockService
    }

    @GetMapping
    List<StockItem> list() {
        stockService.all()
    }

    @GetMapping('/{sku}')
    StockItem get(@PathVariable String sku) {
        stockService.find(sku)
    }

    @PostMapping('/{sku}/reserve')
    boolean reserve(@PathVariable String sku, @RequestParam('qty') int qty) {
        stockService.reserve(sku, qty)
    }
}
