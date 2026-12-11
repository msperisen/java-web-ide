package com.example.orders.repo;

import com.example.orders.domain.Order;

import java.util.Collection;
import java.util.Optional;

public interface OrderRepository {

    Order save(Order order);

    Optional<Order> findById(String id);

    Collection<Order> findAll();
}
