package com.example.inventory

import org.springframework.stereotype.Service

import java.util.concurrent.ConcurrentHashMap

@Service
class StockService {

    private final Map<String, StockItem> items = new ConcurrentHashMap<>()

    StockService() {
        ['sku-1': 100, 'sku-2': 5].each { sku, qty ->
            items[sku] = new StockItem(sku: sku, available: qty)
        }
    }

    StockItem find(String sku) {
        items[sku]
    }

    List<StockItem> all() {
        items.values().sort { it.sku }
    }

    boolean reserve(String sku, int qty) {
        StockItem item = find(sku)
        if (item?.canReserve(qty)) {
            item.reserve(qty)
            return true
        }
        def message = "Cannot reserve ${qty} of ${sku}"
        log(message)
        false
    }

    private void log(String message) {
        println "[stock] $message"
    }
}
