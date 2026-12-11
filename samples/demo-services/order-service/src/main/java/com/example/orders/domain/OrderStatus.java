package com.example.orders.domain;

public enum OrderStatus {
    NEW,
    RESERVED,
    SHIPPED,
    CANCELLED;

    public boolean isFinal() {
        return this == SHIPPED || this == CANCELLED;
    }
}
