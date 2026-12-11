package com.example.orders.service;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;
import org.springframework.web.client.RestClient;

/**
 * Calls the inventory-service over HTTP.
 */
@Component
public class InventoryClient {

    private final RestClient restClient;

    public InventoryClient(@Value("${inventory.base-url}") String baseUrl) {
        this.restClient = RestClient.builder().baseUrl(baseUrl).build();
    }

    public boolean reserve(String sku, int quantity) {
        Boolean ok = restClient.post()
                .uri("/api/stock/{sku}/reserve?qty={qty}", sku, quantity)
                .retrieve()
                .body(Boolean.class);
        return Boolean.TRUE.equals(ok);
    }
}
