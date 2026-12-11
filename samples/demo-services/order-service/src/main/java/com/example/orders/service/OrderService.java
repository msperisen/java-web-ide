package com.example.orders.service;

import com.example.orders.domain.Order;
import com.example.orders.domain.OrderLine;
import com.example.orders.domain.OrderStatus;
import com.example.orders.repo.OrderRepository;
import org.springframework.stereotype.Service;

import java.util.Collection;
import java.util.UUID;

@Service
public class OrderService {

    private final OrderRepository repository;
    private final InventoryClient inventoryClient;

    public OrderService(OrderRepository repository, InventoryClient inventoryClient) {
        this.repository = repository;
        this.inventoryClient = inventoryClient;
    }

    public Order placeOrder(String customerId, Collection<OrderLine> lines) {
        Order order = new Order(UUID.randomUUID().toString(), customerId);
        lines.forEach(order::addLine);
        if (reserveStock(order)) {
            order.setStatus(OrderStatus.RESERVED);
        }
        return repository.save(order);
    }

    public Order cancel(String orderId) {
        Order order = findOrder(orderId);
        if (order.getStatus().isFinal()) {
            throw new IllegalStateException("Order already " + order.getStatus());
        }
        order.setStatus(OrderStatus.CANCELLED);
        return repository.save(order);
    }

    public Order findOrder(String orderId) {
        return repository.findById(orderId)
                .orElseThrow(() -> new OrderNotFoundException(orderId));
    }

    public Collection<Order> allOrders() {
        return repository.findAll();
    }

    private boolean reserveStock(Order order) {
        for (OrderLine line : order.getLines()) {
            if (!inventoryClient.reserve(line.sku(), line.quantity())) {
                return false;
            }
        }
        return true;
    }
}
