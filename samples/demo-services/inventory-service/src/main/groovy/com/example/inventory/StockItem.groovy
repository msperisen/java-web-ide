package com.example.inventory

import groovy.transform.Canonical

/**
 * Stock level for one SKU.
 */
@Canonical
class StockItem {
    String sku
    int available
    int reserved = 0

    boolean canReserve(int qty) {
        available - reserved >= qty
    }

    void reserve(int qty) {
        reserved += qty
    }
}
