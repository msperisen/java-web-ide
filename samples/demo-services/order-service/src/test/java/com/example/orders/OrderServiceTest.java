package com.example.orders;

import com.example.orders.domain.Order;
import com.example.orders.domain.OrderLine;
import com.example.orders.domain.OrderStatus;
import com.example.orders.repo.InMemoryOrderRepository;
import com.example.orders.service.InventoryClient;
import com.example.orders.service.OrderService;
import org.junit.jupiter.api.Test;

import java.math.BigDecimal;
import java.util.List;

import static org.junit.jupiter.api.Assertions.assertEquals;

class OrderServiceTest {

    @Test
    void placesAndReservesOrder() {
        InventoryClient inventory = new InventoryClient("http://localhost") {
            @Override
            public boolean reserve(String sku, int quantity) {
                return true;
            }
        };
        OrderService service = new OrderService(new InMemoryOrderRepository(), inventory);
        Order order = service.placeOrder("c1", List.of(new OrderLine("sku-1", 2, BigDecimal.TEN)));
        assertEquals(OrderStatus.RESERVED, order.getStatus());
        assertEquals(new BigDecimal("20"), order.total());
    }
}
